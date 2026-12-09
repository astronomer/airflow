# Licensed to the Apache Software Foundation (ASF) under one
# or more contributor license agreements.  See the NOTICE file
# distributed with this work for additional information
# regarding copyright ownership.  The ASF licenses this file
# to you under the Apache License, Version 2.0 (the
# "License"); you may not use this file except in compliance
# with the License.  You may obtain a copy of the License at
#
#   http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing,
# software distributed under the License is distributed on an
# "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY
# KIND, either express or implied.  See the License for the
# specific language governing permissions and limitations
# under the License.

from __future__ import annotations

import hashlib
import json
import zlib
from contextlib import AsyncExitStack
from datetime import timedelta
from typing import TYPE_CHECKING, Any, Literal, Protocol, TypeVar
from uuid import UUID

import structlog
from cadwyn import VersionedAPIRouter
from fastapi import HTTPException, Request, Security, status
from fastapi.dependencies.utils import get_dependant, get_parameterless_sub_dependant, solve_dependencies
from fastapi.exceptions import RequestValidationError
from sqlalchemy import delete, or_, select
from sqlalchemy.orm import selectinload
from starlette.requests import ClientDisconnect
from uuid6 import uuid7

from airflow._shared.timezones import timezone
from airflow.api_fastapi.common.db.common import SessionDep
from airflow.api_fastapi.core_api.openapi.exceptions import create_openapi_http_exception_doc
from airflow.api_fastapi.execution_api.datamodels.dag_parsing import (
    MAX_PARSE_RESULT_BYTES_HEADER,
    MAX_PUBLICATION_BYTES,
    DagBundleInventoryBody,
    DagBundleInventoryResponse,
    DagBundleStateResponse,
    DagParseResultBody,
    DagParseResultResponse,
    ProcessorWorkAckBody,
    ProcessorWorkClaimBody,
    ProcessorWorkItem,
)
from airflow.api_fastapi.execution_api.datamodels.token import DagProcessorToken
from airflow.api_fastapi.execution_api.security import (
    CurrentDagProcessorToken,
    ExecutionAPIRoute,
    require_auth,
)
from airflow.configuration import conf
from airflow.dag_processing.claims import get_available_work_filter
from airflow.dag_processing.collection import (
    DagBundleOwnershipError,
    DagPublicationValidationError,
    _reject_other_teams_plugin_classes,
    is_source_discovery_failed,
    reject_unpublishable_dags,
    update_dag_parsing_results_in_db,
    validate_dag_bundle_ownership,
)
from airflow.jobs.job import Job
from airflow.models.asset import remove_references_to_deleted_dags
from airflow.models.callback import DagProcessorCallback
from airflow.models.dag import DagModel
from airflow.models.dag_processor_publication_receipt import DagProcessorPublicationReceipt
from airflow.models.dag_processor_work_claim import DagProcessorWorkClaim
from airflow.models.dagbag import DagPriorityParsingRequest
from airflow.models.dagbundle import DagBundleModel
from airflow.models.dagwarning import DagWarning
from airflow.models.errors import ParseImportError
from airflow.sdk.importers.base import DagSourceCode  # noqa: SDK001
from airflow.serialization.serialized_objects import LazyDeserializedDAG
from airflow.utils.sqlalchemy import with_row_locks

if TYPE_CHECKING:
    from collections.abc import Callable, Coroutine

    from pydantic import BaseModel
    from sqlalchemy.orm import Session
    from starlette.responses import Response
    from starlette.types import Message

    from airflow.callbacks.callback_requests import CallbackRequest
    from airflow.utils.sqlalchemy import Select


ACCEPTED_REQUEST_ENCODINGS = "gzip"
"""Advertised in ``Accept-Encoding`` response headers (RFC 7694) so processors know to compress."""


def get_max_parse_result_bytes() -> int:
    """Read the decoded size limit for parse results from ``[execution_api] max_dag_parse_result_size_mib``."""
    mib = conf.getint("execution_api", "max_dag_parse_result_size_mib")
    if mib < 1:
        raise ValueError(f"[execution_api] max_dag_parse_result_size_mib must be at least 1, not {mib}")
    return mib * 1024 * 1024


def _get_max_gzip_bytes(limit: int) -> int:
    """
    Bound the bytes sent for a gzip body whose decoded size is within ``limit``.

    Incompressible input grows under deflate by under 0.1% plus a fixed header, so this admits a valid
    near-limit result while the decoded size remains the real limit.
    """
    return limit + limit // 1024 + 1024


def _build_too_large_error(limit: int, *, size: int | None = None, decoded: bool = False) -> HTTPException:
    """
    Refuse a body over ``limit``; ``size`` is its decoded size when the request declares it.

    The processor reads ``limit`` from the detail, as the replica refusing a result may enforce a lower
    limit than the one the processor read from another replica's catalog.
    """
    body = "Decoded request body" if decoded else "Request body"
    of_size = f" of {size} bytes" if size is not None else ""
    detail: dict[str, Any] = {
        "reason": "too_large",
        "message": f"{body}{of_size} exceeds the {limit}-byte limit",
        "limit": limit,
    }
    if size is not None:
        detail["size"] = size
    return HTTPException(status.HTTP_413_CONTENT_TOO_LARGE, detail=detail)


class _GzipBodyDecoder:
    """Decode a gzip body chunk by chunk, keeping only decoded bytes, up to ``limit``."""

    def __init__(self, limit: int) -> None:
        self._decompressor = zlib.decompressobj(wbits=16 + zlib.MAX_WBITS)
        self._limit = limit
        self._body = bytearray()

    def feed(self, chunk: bytes) -> None:
        while chunk:
            if self._decompressor.eof:
                raise _invalid_gzip()
            try:
                # One byte past the limit is enough to know the body is too large.
                self._body += self._decompressor.decompress(chunk, self._limit - len(self._body) + 1)
            except zlib.error as error:
                raise _invalid_gzip() from error
            if len(self._body) > self._limit:
                raise _build_too_large_error(self._limit, decoded=True)
            chunk = self._decompressor.unconsumed_tail or self._decompressor.unused_data

    def finish(self) -> bytes:
        if not self._decompressor.eof:
            raise _invalid_gzip()
        return bytes(self._body)


def _invalid_gzip() -> HTTPException:
    return HTTPException(status.HTTP_400_BAD_REQUEST, detail="The request body is not a single gzip member")


async def _read_bounded_body(request: Request, *, limit: int, gzipped: bool) -> bytes:
    """
    Read the body, decoding gzip as it arrives, and refuse it once it is over ``limit``.

    Only the returned bytes outlive the call, so the handler validates the body without a second copy.
    """
    max_sent = _get_max_gzip_bytes(limit) if gzipped else limit
    decoder = _GzipBodyDecoder(limit) if gzipped else None
    body = bytearray()
    sent = 0
    try:
        async for chunk in request.stream():
            sent += len(chunk)
            if sent > max_sent:
                raise _build_too_large_error(limit)
            if decoder is not None:
                decoder.feed(chunk)
            else:
                body += chunk
    except ClientDisconnect as error:
        # FastAPI reports a body it could not read as a bad request rather than a server error.
        raise HTTPException(
            status.HTTP_400_BAD_REQUEST, detail="The client disconnected while sending the body"
        ) from error
    return decoder.finish() if decoder is not None else bytes(body)


def _accept_authorized_request() -> None:
    """Stand in for the endpoint while only the route's security dependencies are solved."""


class DagParsingRoute(ExecutionAPIRoute):
    """
    Refuse request bodies over the publication limit before they are read into memory.

    Parse results are limited by ``[execution_api] max_dag_parse_result_size_mib``, which every response
    advertises in ``MAX_PARSE_RESULT_BYTES_HEADER``; the other endpoints by ``MAX_PUBLICATION_BYTES``.
    A gzip-encoded body is decoded while it is read. The limit applies to its decoded size, and the bytes
    sent may exceed it only by deflate's overhead on incompressible input.

    FastAPI solves dependencies only after it has read the body, so the route's security dependencies
    are solved first here: an unauthenticated caller cannot make the server decompress anything.
    """

    def get_route_handler(self) -> Callable[[Request], Coroutine[Any, Any, Response]]:
        handler = super().get_route_handler()
        is_parse_result = self.path_format.endswith("/parse-results")
        authorization = get_dependant(
            path=self.path_format, call=_accept_authorized_request, scope="function"
        )
        for depends in self.dependencies[::-1]:
            authorization.dependencies.insert(
                0, get_parameterless_sub_dependant(depends=depends, path=self.path_format)
            )

        async def authorize(request: Request) -> None:
            async with AsyncExitStack() as stack:
                solved = await solve_dependencies(
                    request=request,
                    dependant=authorization,
                    dependency_overrides_provider=self.dependency_overrides_provider,
                    async_exit_stack=stack,
                    embed_body_fields=False,
                )
            if solved.errors:
                raise RequestValidationError(solved.errors)

        async def handle_bounded_request(request: Request) -> Response:
            parse_result_limit = get_max_parse_result_bytes()
            limit = parse_result_limit if is_parse_result else MAX_PUBLICATION_BYTES
            encoding = request.headers.get("content-encoding", "identity").strip().lower()
            if encoding not in ("identity", "gzip"):
                raise HTTPException(
                    status.HTTP_415_UNSUPPORTED_MEDIA_TYPE,
                    detail=f"Unsupported Content-Encoding {encoding!r}",
                    headers={"Accept-Encoding": ACCEPTED_REQUEST_ENCODINGS},
                )
            gzipped = encoding == "gzip"
            declared = request.headers.get("content-length", "")
            if declared.isdigit() and int(declared) > (_get_max_gzip_bytes(limit) if gzipped else limit):
                raise _build_too_large_error(limit, size=None if gzipped else int(declared))
            await authorize(request)
            pending = [await _read_bounded_body(request, limit=limit, gzipped=gzipped)]
            scope = request.scope
            if gzipped:
                # The handler reads the decoded body, which these headers no longer describe.
                scope = {
                    **scope,
                    "headers": [
                        (name, value)
                        for name, value in scope["headers"]
                        if name.lower() not in (b"content-encoding", b"content-length")
                    ],
                }

            async def receive() -> Message:
                # Hand the body over rather than keep a reference to it for the whole request.
                if pending:
                    return {"type": "http.request", "body": pending.pop(), "more_body": False}
                return await request.receive()

            response = await handler(Request(scope, receive))
            response.headers["Accept-Encoding"] = ACCEPTED_REQUEST_ENCODINGS
            response.headers[MAX_PARSE_RESULT_BYTES_HEADER] = str(parse_result_limit)
            return response

        return handle_bounded_request


log = structlog.get_logger(__name__)
router = VersionedAPIRouter(route_class=DagParsingRoute)


def _compute_payload_hash(body: BaseModel, *, exclude: set[str] | None = None) -> str:
    """Hash a request body independently of key order; a non-JSON float raises ValueError."""
    payload = json.dumps(body.model_dump(mode="json", exclude=exclude), sort_keys=True, allow_nan=False)
    return hashlib.sha256(payload.encode()).hexdigest()


def _validate_job(
    job_id: int, token: DagProcessorToken, *, session: Session, for_update: bool = True
) -> None:
    if job_id != token.claims.job_id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, detail={"reason": "not_found"})
    query = select(Job).where(Job.id == job_id)
    # Publications lock the Job to serialize receipt creation and fence completion or replacement.
    job = session.scalar(query.with_for_update() if for_update else query)
    if job is None or job.session_id != token.id or job.end_date is not None:
        raise HTTPException(status.HTTP_403_FORBIDDEN, detail={"reason": "job_closed"})


def _build_replay_response(
    receipt: DagProcessorPublicationReceipt, payload_hash: str
) -> DagParseResultResponse:
    if receipt.payload_hash != payload_hash:
        raise HTTPException(status.HTTP_409_CONFLICT, detail={"reason": "publication_conflict"})
    return DagParseResultResponse(attempt_id=receipt.attempt_id, accepted_at=receipt.accepted_at)


@router.post(
    "/{job_id}/parse-results",
    responses=create_openapi_http_exception_doc(
        [
            (status.HTTP_403_FORBIDDEN, "The bundle is not granted, or the Job has ended"),
            status.HTTP_404_NOT_FOUND,
            status.HTTP_409_CONFLICT,
            status.HTTP_413_CONTENT_TOO_LARGE,
            status.HTTP_422_UNPROCESSABLE_CONTENT,
        ]
    ),
    dependencies=[Security(require_auth, scopes=["token:dag_processor"])],
)
def publish_parse_result(
    job_id: int,
    body: DagParseResultBody,
    *,
    session: SessionDep,
    token: DagProcessorToken = CurrentDagProcessorToken,
) -> DagParseResultResponse:
    """Atomically publish a file's results and a receipt, without reading the processor's filesystem."""
    if body.bundle_name not in token.claims.dag_bundles:
        raise HTTPException(status.HTTP_403_FORBIDDEN, detail={"reason": "bundle_not_granted"})
    try:
        payload_hash = _compute_payload_hash(body)
    except ValueError:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, detail="Invalid JSON value")
    source_key = hashlib.sha256(
        json.dumps(["parse", body.bundle_name, body.relative_fileloc]).encode()
    ).hexdigest()
    # A resent attempt is answered from its receipt without validating its Dags again. Attempt IDs are
    # never reused, so a committed receipt for this attempt is final without the Job lock.
    _validate_job(job_id, token, session=session, for_update=False)
    receipt = session.get(DagProcessorPublicationReceipt, (job_id, source_key))
    if receipt is not None:
        if receipt.attempt_id == body.attempt_id:
            return _build_replay_response(receipt, payload_hash)
        # The recheck under the Job lock must read the row again, not this copy.
        session.expunge(receipt)

    dags = [LazyDeserializedDAG(data=document) for document in body.serialized_dags]
    dag_ids = [dag.dag_id for dag in dags]
    import_errors = {(body.bundle_name, path): error for path, error in body.import_errors.items()}
    # Deserializing every Dag is the slow part of a publication and needs none of the locks below.
    dags = reject_unpublishable_dags(body.bundle_name, dags, import_errors, session=session)

    _validate_job(job_id, token, session=session)
    receipt = session.get(DagProcessorPublicationReceipt, (job_id, source_key))
    if receipt is not None:
        if receipt.attempt_id == body.attempt_id:
            return _build_replay_response(receipt, payload_hash)
        if body.dispatch_sequence <= receipt.dispatch_sequence:
            raise HTTPException(status.HTTP_409_CONFLICT, detail={"reason": "publication_superseded"})

    bundle = session.scalar(
        select(DagBundleModel).where(DagBundleModel.name == body.bundle_name).with_for_update(key_share=True)
    )
    if bundle is None or not bundle.active:
        raise HTTPException(status.HTTP_409_CONFLICT, detail={"reason": "bundle_inactive"})
    if body.bundle_revision != bundle.parse_revision or (
        bundle.parse_revision is not None and body.bundle_version != bundle.version
    ):
        raise HTTPException(status.HTTP_409_CONFLICT, detail={"reason": "source_changed"})
    # The check before the locks may have read a team that a reassignment has since replaced. On MySQL
    # the bundle lock waits for that reassignment to commit, so the team read here is current.
    dags = _reject_other_teams_plugin_classes(body.bundle_name, dags, import_errors, session=session)
    accepted_ids = {dag.dag_id for dag in dags}
    existing = session.scalars(
        select(DagModel)
        .where(DagModel.dag_id.in_(dag_ids))
        .order_by(DagModel.dag_id)
        .with_for_update(key_share=True)
    ).all()
    try:
        validate_dag_bundle_ownership(existing, body.bundle_name, session=session)
    except DagBundleOwnershipError as error:
        raise HTTPException(
            status.HTTP_409_CONFLICT, detail={"reason": "dag_owned_by_another_bundle"}
        ) from error

    # Dags missing from an accepted result, or dropped from it as invalid, go stale in the same
    # transaction: a dropped Dag that moved within a container would otherwise keep its old row live.
    # DB mode waits stale_dag_threshold because its manager compares file and Dag parse times written
    # separately; a publication has no such gap. A failed container cannot list its members, so they
    # get the threshold as a grace period. _update_import_errors marks Dags stale immediately when an
    # error names their definition, except when the processor has no result: like a DB-mode timeout,
    # that leaves the file's Dags to the threshold, which also covers Dags another processor published.
    cutoff = timezone.utcnow() - timedelta(seconds=conf.getint("dag_processor", "stale_dag_threshold"))
    source_filter = or_(
        DagModel.relative_fileloc == body.relative_fileloc,
        DagModel.relative_fileloc.startswith(body.relative_fileloc + "/", autoescape=True),
    )
    missing = session.scalars(
        select(DagModel)
        .where(DagModel.bundle_name == body.bundle_name, source_filter, DagModel.dag_id.not_in(accepted_ids))
        .order_by(DagModel.dag_id)
        .with_for_update(key_share=True)
    )
    for stored_dag in missing:
        failed = body.relative_fileloc in body.import_errors
        if not failed or (stored_dag.last_parsed_time is not None and stored_dag.last_parsed_time < cutoff):
            stored_dag.is_stale = True

    files_parsed = {(body.bundle_name, path) for path in [body.relative_fileloc, *body.parsed_definitions]}
    files_parsed.update(import_errors)
    source_codes = {
        dag_id: body.source_codes[source_index] for dag_id, source_index in body.dag_source_indexes.items()
    }
    try:
        update_dag_parsing_results_in_db(
            bundle_name=body.bundle_name,
            bundle_version=body.bundle_version,
            version_data=body.version_data,
            dags=dags,
            import_errors=import_errors,
            parse_duration=body.parse_duration,
            # dag_warning has a foreign key to dag, and a dropped Dag may have no row.
            warnings={
                DagWarning(**warning.model_dump())
                for warning in body.warnings
                if warning.dag_id in accepted_ids
            },
            files_parsed=files_parsed,
            dag_source_codes={
                dag_id: DagSourceCode(
                    source_code=source.source_code
                    if source.source_code is not None
                    else "Source unavailable",
                    language=source.language,
                )
                for dag_id, source in source_codes.items()
            },
            atomic=True,
            enforce_bundle_ownership=True,
            resolve_bundle_paths=False,
            dags_checked=True,
            mark_errored_dags_stale=not body.result_unavailable,
            session=session,
        )
    except DagPublicationValidationError as error:
        raise HTTPException(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail={"reason": "invalid_dag", "message": str(error)},
        ) from error
    except DagBundleOwnershipError as error:
        raise HTTPException(
            status.HTTP_409_CONFLICT, detail={"reason": "dag_owned_by_another_bundle"}
        ) from error
    if receipt is None:
        receipt = DagProcessorPublicationReceipt(job_id=job_id, source_key=source_key)
        session.add(receipt)
    receipt.attempt_id = body.attempt_id
    receipt.dispatch_sequence = body.dispatch_sequence
    receipt.payload_hash = payload_hash
    receipt.accepted_at = timezone.utcnow()
    receipt.bundle_revision = body.bundle_revision
    session.flush()
    return DagParseResultResponse(attempt_id=receipt.attempt_id, accepted_at=receipt.accepted_at)


@router.get(
    "/{job_id}/bundles",
    responses=create_openapi_http_exception_doc(
        [(status.HTTP_403_FORBIDDEN, "The Job has ended or was replaced"), status.HTTP_404_NOT_FOUND]
    ),
    dependencies=[Security(require_auth, scopes=["token:dag_processor"])],
)
def get_bundles(
    job_id: int, *, session: SessionDep, token: DagProcessorToken = CurrentDagProcessorToken
) -> list[DagBundleStateResponse]:
    """Read the provisioned catalog without constructing providers on the API server."""
    _validate_job(job_id, token, session=session, for_update=False)
    bundles = session.scalars(
        select(DagBundleModel)
        .options(selectinload(DagBundleModel.teams))
        .where(DagBundleModel.name.in_(token.claims.dag_bundles), DagBundleModel.active.is_(True))
        .order_by(DagBundleModel.name)
    )
    return [
        DagBundleStateResponse(
            name=bundle.name,
            version=bundle.version,
            last_refreshed=bundle.last_refreshed,
            revision=bundle.parse_revision,
            team_name=bundle.team_name,
        )
        for bundle in bundles
    ]


@router.post(
    "/{job_id}/bundles/{bundle_name:path}/inventory",
    responses=create_openapi_http_exception_doc(
        [
            (status.HTTP_403_FORBIDDEN, "The bundle is not granted, or the Job has ended"),
            status.HTTP_404_NOT_FOUND,
            status.HTTP_409_CONFLICT,
            status.HTTP_413_CONTENT_TOO_LARGE,
        ]
    ),
    dependencies=[Security(require_auth, scopes=["token:dag_processor"])],
)
def publish_inventory(
    job_id: int,
    bundle_name: str,
    body: DagBundleInventoryBody,
    *,
    session: SessionDep,
    token: DagProcessorToken = CurrentDagProcessorToken,
) -> DagBundleInventoryResponse:
    """Reconcile observed sources in one bundle, preserving sources whose discovery failed."""
    if bundle_name not in token.claims.dag_bundles:
        raise HTTPException(status.HTTP_403_FORBIDDEN, detail={"reason": "bundle_not_granted"})
    source_key = hashlib.sha256(json.dumps(["inventory", bundle_name]).encode()).hexdigest()
    payload_hash = _compute_payload_hash(body)
    _validate_job(job_id, token, session=session)
    receipt = session.get(DagProcessorPublicationReceipt, (job_id, source_key))
    if receipt is not None:
        if receipt.attempt_id == body.attempt_id:
            if receipt.payload_hash != payload_hash or receipt.bundle_revision is None:
                raise HTTPException(status.HTTP_409_CONFLICT, detail={"reason": "publication_conflict"})
            return DagBundleInventoryResponse(
                attempt_id=receipt.attempt_id,
                accepted_at=receipt.accepted_at,
                revision=receipt.bundle_revision,
            )
        if body.dispatch_sequence <= receipt.dispatch_sequence:
            raise HTTPException(status.HTTP_409_CONFLICT, detail={"reason": "publication_superseded"})
    bundle = session.scalar(
        select(DagBundleModel).where(DagBundleModel.name == bundle_name).with_for_update(key_share=True)
    )
    if bundle is None or not bundle.active:
        raise HTTPException(status.HTTP_409_CONFLICT, detail={"reason": "bundle_inactive"})
    if body.expected_revision != bundle.parse_revision:
        raise HTTPException(status.HTTP_409_CONFLICT, detail={"reason": "source_changed"})
    inventory_hash = hashlib.sha256(
        json.dumps([body.version, sorted(body.files), sorted(body.failed_sources)]).encode()
    ).hexdigest()
    if bundle.inventory_hash != inventory_hash or bundle.parse_revision is None:
        bundle.parse_revision = uuid7()
        bundle.inventory_hash = inventory_hash
    bundle.version = body.version
    bundle.last_refreshed = timezone.utcnow()
    present = set(body.files)
    failed_sources = set(body.failed_sources)

    # Like DagModel.deactivate_deleted_dags, a NULL location (a 2.x row never parsed since) is not present.
    def is_removed(relative_fileloc: str | None) -> bool:
        return relative_fileloc not in present and not is_source_discovery_failed(
            relative_fileloc, failed_sources
        )

    # Lock only Dags whose sources were removed, so the rest of the bundle stays available to the scheduler.
    removed = sorted(
        dag_id
        for dag_id, relative_fileloc in session.execute(
            select(DagModel.dag_id, DagModel.relative_fileloc).where(DagModel.bundle_name == bundle_name)
        )
        if is_removed(relative_fileloc)
    )
    deactivated = False
    for start in range(0, len(removed), 500):
        for dag in session.scalars(
            select(DagModel)
            .where(
                DagModel.dag_id.in_(removed[start : start + 500]),
                DagModel.bundle_name == bundle_name,
            )
            .order_by(DagModel.dag_id)
            .with_for_update(key_share=True)
        ):
            if is_removed(dag.relative_fileloc):
                dag.is_stale = True
                deactivated = True
    if deactivated:
        session.flush()
        remove_references_to_deleted_dags(session=session)
    error_ids = [
        error_id
        for error_id, filename in session.execute(
            select(ParseImportError.id, ParseImportError.filename).where(
                ParseImportError.bundle_name == bundle_name
            )
        )
        if is_removed(filename)
    ]
    for start in range(0, len(error_ids), 500):
        session.execute(
            delete(ParseImportError).where(ParseImportError.id.in_(error_ids[start : start + 500]))
        )
    if receipt is None:
        receipt = DagProcessorPublicationReceipt(job_id=job_id, source_key=source_key)
        session.add(receipt)
    receipt.attempt_id = body.attempt_id
    receipt.dispatch_sequence = body.dispatch_sequence
    receipt.payload_hash = payload_hash
    receipt.accepted_at = bundle.last_refreshed
    receipt.bundle_revision = bundle.parse_revision
    session.flush()
    return DagBundleInventoryResponse(
        attempt_id=receipt.attempt_id,
        accepted_at=receipt.accepted_at,
        revision=bundle.parse_revision,
    )


WorkT = TypeVar("WorkT", DagProcessorCallback, DagPriorityParsingRequest)


class _RequestedWork(Protocol[WorkT]):
    model: type[WorkT]
    kind: Literal["callbacks", "priority"]

    def build_query(self, *, replaying: bool) -> Select[WorkT]: ...

    def get_payload(self, work: WorkT) -> tuple[str, CallbackRequest | None]: ...

    def parse_key(self, work_id: str) -> UUID | str: ...


class _CallbackWork:
    model = DagProcessorCallback
    kind: Literal["callbacks", "priority"] = "callbacks"

    def build_query(self, *, replaying: bool) -> Select[DagProcessorCallback]:
        query = select(self.model).order_by(self.model.priority_weight.desc(), self.model.id)
        if not replaying:
            query = query.where(self.model.state.is_(None))
        return query

    def get_payload(self, work: DagProcessorCallback) -> tuple[str, CallbackRequest]:
        request = work.get_callback_request()
        return request.filepath, request

    def parse_key(self, work_id: str) -> UUID:
        try:
            return UUID(work_id)
        except ValueError as error:
            raise HTTPException(
                status.HTTP_422_UNPROCESSABLE_CONTENT, detail="Invalid callback ID"
            ) from error


class _PriorityWork:
    model = DagPriorityParsingRequest
    kind: Literal["callbacks", "priority"] = "priority"

    def build_query(self, *, replaying: bool) -> Select[DagPriorityParsingRequest]:
        return select(self.model).order_by(self.model.id)

    def get_payload(self, work: DagPriorityParsingRequest) -> tuple[str, None]:
        return work.relative_fileloc, None

    def parse_key(self, work_id: str) -> str:
        return work_id


@router.post(
    "/{job_id}/requested-work/{kind}/claim",
    responses=create_openapi_http_exception_doc(
        [status.HTTP_403_FORBIDDEN, status.HTTP_404_NOT_FOUND, status.HTTP_409_CONFLICT]
    ),
    dependencies=[Security(require_auth, scopes=["token:dag_processor"])],
)
def claim_work(
    job_id: int,
    kind: Literal["callbacks", "priority"],
    body: ProcessorWorkClaimBody,
    *,
    session: SessionDep,
    token: DagProcessorToken = CurrentDagProcessorToken,
) -> list[ProcessorWorkItem]:
    """Replay outstanding work without letting an old or empty claim take new requests."""
    if not set(body.bundle_names) <= token.claims.dag_bundles:
        raise HTTPException(status.HTTP_403_FORBIDDEN, detail={"reason": "bundle_not_granted"})
    _validate_job(job_id, token, session=session)
    if kind == "callbacks":
        return _claim_work(_CallbackWork(), job_id, body, token.claims.dag_bundles, session=session)
    return _claim_work(_PriorityWork(), job_id, body, token.claims.dag_bundles, session=session)


def _claim_work(
    source: _RequestedWork[WorkT],
    job_id: int,
    body: ProcessorWorkClaimBody,
    granted_bundles: frozenset[str],
    *,
    session: Session,
) -> list[ProcessorWorkItem]:
    model = source.model
    receipt = session.get(DagProcessorWorkClaim, (job_id, source.kind))
    payload_hash = _compute_payload_hash(body, exclude={"replay_only"})
    replaying = receipt is not None and body.claim_sequence <= receipt.claim_sequence
    query = source.build_query(replaying=replaying)
    if receipt is not None and replaying:
        if body.claim_sequence < receipt.claim_sequence:
            return []
        if receipt.claim_id != body.claim_id or receipt.payload_hash != payload_hash:
            raise HTTPException(status.HTTP_409_CONFLICT, detail={"reason": "claim_conflict"})
        query = query.where(model.processor_job_id == job_id, model.processor_claim_id == body.claim_id)
    else:
        if receipt is None:
            receipt = DagProcessorWorkClaim(job_id=job_id, kind=source.kind)
            session.add(receipt)
        receipt.claim_id = body.claim_id
        receipt.claim_sequence = body.claim_sequence
        receipt.payload_hash = payload_hash
        if body.replay_only:
            # Fence the original request if it arrives after this replay finds no receipt.
            return []
        ready = select(DagBundleModel.name).where(DagBundleModel.active.is_(True))
        query = query.where(
            model.bundle_name.in_(body.bundle_names),
            model.bundle_name.in_(ready),
            get_available_work_filter(model.processor_job_id),
        )
    if not replaying:
        query = with_row_locks(query.limit(body.limit), session=session, skip_locked=True)
    replay = session.scalars(query).all()
    if not replaying:
        for work in replay:
            work.processor_job_id = job_id
            work.processor_claim_id = body.claim_id
    result = []
    for work in replay:
        if work.bundle_name is None or work.bundle_name not in granted_bundles:
            raise HTTPException(status.HTTP_403_FORBIDDEN, detail={"reason": "bundle_not_granted"})
        try:
            path, callback = source.get_payload(work)
            item = ProcessorWorkItem(
                id=str(work.id),
                claim_id=body.claim_id,
                bundle_name=work.bundle_name,
                relative_fileloc=path,
                callback=callback,
            )
        except (AttributeError, KeyError, TypeError, ValueError) as error:
            if source.kind != "callbacks":
                raise
            # Keep the unreadable row claimed until this Job ends so later polls can reach other callbacks.
            log.warning(
                "Withholding unreadable stored callback until the Dag processor Job ends",
                job_id=job_id,
                callback_id=str(work.id),
                error_type=type(error).__name__,
            )
            continue
        result.append(item)
    return result


@router.post(
    "/{job_id}/requested-work/{kind}/{work_id}/ack",
    responses=create_openapi_http_exception_doc(
        [
            status.HTTP_403_FORBIDDEN,
            status.HTTP_404_NOT_FOUND,
            status.HTTP_409_CONFLICT,
            status.HTTP_422_UNPROCESSABLE_CONTENT,
        ]
    ),
    status_code=status.HTTP_204_NO_CONTENT,
    dependencies=[Security(require_auth, scopes=["token:dag_processor"])],
)
def acknowledge_work(
    job_id: int,
    kind: Literal["callbacks", "priority"],
    work_id: str,
    body: ProcessorWorkAckBody,
    *,
    session: SessionDep,
    token: DagProcessorToken = CurrentDagProcessorToken,
) -> None:
    """Reject acknowledgments that could consume a replacement owner's claim."""
    _validate_job(job_id, token, session=session)
    if kind == "callbacks":
        _acknowledge_work(_CallbackWork(), job_id, work_id, body, token.claims.dag_bundles, session=session)
    else:
        _acknowledge_work(_PriorityWork(), job_id, work_id, body, token.claims.dag_bundles, session=session)


def _acknowledge_work(
    source: _RequestedWork[WorkT],
    job_id: int,
    work_id: str,
    body: ProcessorWorkAckBody,
    granted_bundles: frozenset[str],
    *,
    session: Session,
) -> None:
    key = source.parse_key(work_id)
    work = session.scalar(
        select(source.model).where(source.model.id == key).with_for_update(),
    )
    if work is None:
        return
    if work.bundle_name not in granted_bundles:
        raise HTTPException(status.HTTP_403_FORBIDDEN, detail={"reason": "bundle_not_granted"})
    if (work.processor_job_id, work.processor_claim_id) != (job_id, body.claim_id):
        raise HTTPException(status.HTTP_409_CONFLICT, detail={"reason": "claim_replaced"})
    # Callback runners log individual failures without failing the child process;
    # an acknowledgment confirms delivery, not successful execution of user code.
    session.delete(work)
