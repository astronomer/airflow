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
"""
An Execution API that keeps one task instance's data in memory, for the Task SDK's own client.

The real task runner, supervisor and API client run unchanged against it: only the server is replaced. It
speaks the version of the Execution API that the Task SDK client was generated from
(:data:`airflow.sdk.api.datamodels._generated.API_VERSION`) and answers the routes a task needs: starting and
reporting the task instance, XComs, Variables, Connections and the task state store. Any other route is
refused by name with a 501 and recorded in :attr:`InMemoryExecutionAPI.refused`, so the caller can say what the
task asked for instead of letting it see an answer the real server would not give.

:data:`ROUTES` lists every route of the real Execution API. A test in airflow-core runs the same scenarios
against this API and against the real one, and fails when a route of the real API is missing from the list,
when an answered route has no scenario, or when the two answer a scenario differently.
"""

from __future__ import annotations

import json
import re
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any, Final
from uuid import UUID

import httpx2
from pydantic import BaseModel, ValidationError

from airflow.sdk.api.client import Client
from airflow.sdk.api.datamodels._generated import (
    API_VERSION,
    ConnectionResponse,
    PrevSuccessfulDagRunResponse,
    TaskStateStorePutBody,
    TIAwaitingInputStatePayload,
    TIDeferredStatePayload,
    TIEnterRunningPayload,
    TIHeartbeatInfo,
    TIRescheduleStatePayload,
    TIRetryStatePayload,
    TIRunContext,
    TISuccessStatePayload,
    TITerminalStatePayload,
    VariablePostBody,
)
from airflow.sdk.bases.xcom import BaseXCom
from airflow.sdk.configuration import conf

# dag_id, run_id, task_id, key, map_index
_XComKey = tuple[str, str, str, str, int]
_JSON_HEADERS: Final = {"content-type": "application/json", "airflow-api-version": API_VERSION}

_NOT_FOUND = {"reason": "not_found", "message": "Not found"}


@dataclass(frozen=True)
class Route:
    """One route of the Execution API, with the method of :class:`InMemoryExecutionAPI` that answers it."""

    method: str
    path: str
    # What a caller asked for, as a refusal names it, e.g. "trigger a Dag run".
    operation: str
    # None when the in-memory API refuses the route.
    handler: str | None = None

    @property
    def name(self) -> str:
        return f"{self.method} {self.path}"


def _refuse_route(method: str, path: str, operation: str) -> Route:
    return Route(method, path, operation)


# Every route of the Execution API at API_VERSION. The first match wins, so a path with a literal segment
# comes before the one with a parameter in its place.
ROUTES: Final[tuple[Route, ...]] = (
    Route("PATCH", "/task-instances/{task_instance_id}/run", "start the task instance", "_start"),
    Route("PATCH", "/task-instances/{task_instance_id}/state", "report the task state", "_report_state"),
    Route("PUT", "/task-instances/{task_instance_id}/heartbeat", "send a heartbeat", "_record_heartbeat"),
    Route(
        "PUT", "/task-instances/{task_instance_id}/rtif", "store the rendered fields", "_set_rendered_fields"
    ),
    Route(
        "PATCH",
        "/task-instances/{task_instance_id}/rendered-map-index",
        "store the rendered map index",
        "_set_rendered_map_index",
    ),
    Route(
        "PATCH",
        "/task-instances/{task_instance_id}/skip-downstream",
        "skip downstream tasks",
        "_skip_downstream",
    ),
    Route(
        "GET",
        "/task-instances/{task_instance_id}/validate-inlets-and-outlets",
        "validate the inlets and outlets",
        "_validate_assets",
    ),
    Route(
        "GET",
        "/task-instances/{task_instance_id}/previous-successful-dagrun",
        "read the previous successful Dag run",
        "_get_previous_success",
    ),
    _refuse_route("PATCH", "/task-instances/{task_instance_id}/dag-run-note", "update the note of a Dag run"),
    _refuse_route("GET", "/task-instances/breadcrumbs", "read the task breadcrumbs of a Dag run"),
    _refuse_route("GET", "/task-instances/count", "count task instances"),
    _refuse_route("GET", "/task-instances/states", "read the states of other task instances"),
    _refuse_route("GET", "/task-instances/previous/{dag_id}/{task_id}", "read the previous task instance"),
    _refuse_route(
        "GET", "/task-reschedules/{task_instance_id}/start_date", "read when a rescheduled task began"
    ),
    Route(
        "GET",
        "/xcoms/{dag_id}/{run_id}/{task_id}/{key:path}/slice",
        "read a slice of mapped XComs",
        "_get_xcom_slice",
    ),
    Route(
        "GET",
        "/xcoms/{dag_id}/{run_id}/{task_id}/{key:path}/item/{offset}",
        "read one of the mapped XComs",
        "_get_xcom_item",
    ),
    Route("GET", "/xcoms/{dag_id}/{run_id}/{task_id}/{key:path}", "read an XCom", "_get_xcom"),
    Route("HEAD", "/xcoms/{dag_id}/{run_id}/{task_id}/{key:path}", "count mapped XComs", "_count_xcoms"),
    Route("POST", "/xcoms/{dag_id}/{run_id}/{task_id}/{key:path}", "write an XCom", "_set_xcom"),
    Route("DELETE", "/xcoms/{dag_id}/{run_id}/{task_id}/{key:path}", "delete an XCom", "_delete_xcom"),
    Route("GET", "/connections/{connection_id:path}", "read a Connection", "_get_connection"),
    Route("GET", "/variables/keys", "list the Variable keys", "_list_variable_keys"),
    Route("GET", "/variables/{variable_key:path}", "read a Variable", "_get_variable"),
    Route("PUT", "/variables/{variable_key:path}", "write a Variable", "_set_variable"),
    Route("DELETE", "/variables/{variable_key:path}", "delete a Variable", "_delete_variable"),
    Route("GET", "/store/ti/{task_instance_id}/{key:path}", "read the task state", "_get_task_state"),
    Route("PUT", "/store/ti/{task_instance_id}/{key:path}", "write the task state", "_set_task_state"),
    Route("DELETE", "/store/ti/{task_instance_id}/{key:path}", "delete task state", "_delete_task_state"),
    Route("DELETE", "/store/ti/{task_instance_id}", "clear the task state", "_clear_task_state"),
    _refuse_route("GET", "/store/asset/by-name/value", "read the state of an asset"),
    _refuse_route("PUT", "/store/asset/by-name/value", "write the state of an asset"),
    _refuse_route("DELETE", "/store/asset/by-name/value", "delete the state of an asset"),
    _refuse_route("DELETE", "/store/asset/by-name/clear", "clear the state of an asset"),
    _refuse_route("GET", "/store/asset/by-uri/value", "read the state of an asset"),
    _refuse_route("PUT", "/store/asset/by-uri/value", "write the state of an asset"),
    _refuse_route("DELETE", "/store/asset/by-uri/value", "delete the state of an asset"),
    _refuse_route("DELETE", "/store/asset/by-uri/clear", "clear the state of an asset"),
    _refuse_route("GET", "/asset-events/by-asset", "read asset events"),
    _refuse_route("GET", "/asset-events/by-asset-alias", "read asset events"),
    _refuse_route("GET", "/assets/by-alias", "look up an asset alias"),
    _refuse_route("GET", "/assets/by-name", "look up an asset"),
    _refuse_route("GET", "/assets/by-uri", "look up an asset"),
    _refuse_route("GET", "/connection-tests/{connection_test_id}/connection", "test a Connection"),
    _refuse_route("PATCH", "/connection-tests/{connection_test_id}", "test a Connection"),
    _refuse_route("GET", "/dag-runs/count", "count Dag runs"),
    _refuse_route("GET", "/dag-runs/previous", "read the previous Dag run"),
    _refuse_route("GET", "/dag-runs/{dag_id}/previous", "read the previous Dag run"),
    _refuse_route("GET", "/dag-runs/{dag_id}/{run_id}", "read another Dag run"),
    _refuse_route("POST", "/dag-runs/{dag_id}/{run_id}", "trigger a Dag run"),
    _refuse_route("POST", "/dag-runs/{dag_id}/{run_id}/clear", "clear a Dag run"),
    _refuse_route("GET", "/dag-runs/{dag_id}/{run_id}/state", "read the state of another Dag run"),
    _refuse_route("GET", "/dags/{dag_id}", "read a Dag"),
    _refuse_route("GET", "/health", "check the health of the API"),
    _refuse_route("GET", "/health/ping", "ping the API"),
    _refuse_route("GET", "/hitlDetails/{task_instance_id}", "read a human-in-the-loop request"),
    _refuse_route("PATCH", "/hitlDetails/{task_instance_id}", "answer a human-in-the-loop request"),
    _refuse_route("POST", "/hitlDetails/{task_instance_id}", "ask for human input"),
    _refuse_route("PATCH", "/callbacks/{callback_id}/run", "run a callback"),
    _refuse_route("PATCH", "/callbacks/{callback_id}/state", "report the state of a callback"),
    _refuse_route("POST", "/jobs", "register a Dag processor job"),
    _refuse_route("GET", "/jobs/{job_id}/bundles", "list the Dag bundles of a job"),
    _refuse_route("POST", "/jobs/{job_id}/bundles/{bundle_name:path}/inventory", "report a bundle inventory"),
    _refuse_route("POST", "/jobs/{job_id}/complete", "complete a Dag processor job"),
    _refuse_route("POST", "/jobs/{job_id}/heartbeat", "send a Dag processor job heartbeat"),
    _refuse_route("POST", "/jobs/{job_id}/parse-results", "report Dag parse results"),
    _refuse_route("POST", "/jobs/{job_id}/parse-token", "get a Dag parse token"),
    _refuse_route("POST", "/jobs/{job_id}/requested-work/{kind}/claim", "claim requested Dag processor work"),
    _refuse_route(
        "POST",
        "/jobs/{job_id}/requested-work/{kind}/{work_id}/ack",
        "acknowledge requested Dag processor work",
    ),
)


@dataclass(frozen=True)
class RefusedRequest:
    """A request the in-memory API refused, named as its caller asked for it."""

    operation: str
    # The route, as ROUTES names it; None for a path the Execution API has no route for.
    route: str | None
    method: str
    path: str

    def __str__(self) -> str:
        return f"{self.operation} ({self.route or f'{self.method} {self.path}'})"


@dataclass
class TaskOutcome:
    """How the task instance's attempt ended, as the client reported it."""

    state: str
    # The request body as the client sent it: its fields depend on the state, e.g. a deferral's trigger.
    payload: BaseModel
    end_date: datetime | None = None


_STATE_PAYLOADS: Final[dict[str, type[BaseModel]]] = {
    "success": TISuccessStatePayload,
    "up_for_retry": TIRetryStatePayload,
    "deferred": TIDeferredStatePayload,
    "up_for_reschedule": TIRescheduleStatePayload,
    "awaiting_input": TIAwaitingInputStatePayload,
}


def compile_path(template: str) -> re.Pattern[str]:
    """
    Match a path the way Starlette matches a route: ``{name}`` is one segment, ``{name:path}`` any.

    The Task SDK does not depend on Starlette, so its own ``compile_path`` is not available here.
    """
    pattern = ""
    for part in re.split(r"(\{\w+(?::path)?\})", template):
        if parameter := re.fullmatch(r"\{(\w+)(:path)?\}", part):
            pattern += f"(?P<{parameter[1]}>{'.+' if parameter[2] else '[^/]+'})"
        else:
            pattern += re.escape(part)
    return re.compile(pattern)


class _NoRetryClient(Client):
    """A client whose requests are not retried: a refusal is final, and the server is in this process."""

    def request(self, *args: Any, retry: bool = False, **kwargs: Any) -> httpx2.Response:
        return super().request(*args, retry=False, **kwargs)


@dataclass
class InMemoryExecutionAPI:
    """
    Answer the Execution API requests of one task instance from dictionaries.

    The attributes hold what the task instance wrote and what it can read; a caller fills them before the
    task starts and reads them after. Nothing outlives the object.

    :param run_context: What starting the task instance answers: its Dag run, retry settings and, for a task
        of another language, its arguments and timeout.
    :param ti_id: The task instance this serves; a request for another is answered as not found. Any if None.
    """

    run_context: TIRunContext
    ti_id: UUID | None = None
    xcoms: dict[_XComKey, Any] = field(default_factory=dict)
    variables: dict[str, str] = field(default_factory=dict)
    connections: dict[str, ConnectionResponse] = field(default_factory=dict)
    task_state: dict[str, Any] = field(default_factory=dict)
    previous_success: PrevSuccessfulDagRunResponse = field(default_factory=PrevSuccessfulDagRunResponse)
    outcome: TaskOutcome | None = None
    heartbeats: int = 0
    rendered_fields: dict[str, Any] | None = None
    rendered_map_index: str | None = None
    skipped_downstream: list[Any] = field(default_factory=list)
    refused: list[RefusedRequest] = field(default_factory=list)
    # The XComs the task asked for and did not find, as (dag_id, run_id, task_id, key, map_index).
    missing_xcoms: list[_XComKey] = field(default_factory=list)
    # Routes that answered at least one request.
    answered_routes: set[str] = field(default_factory=set)
    _started: TIEnterRunningPayload | None = field(default=None, init=False, repr=False)
    # When each task state key expires. The real store only records it, and removes what has expired in a
    # periodic cleanup, so a key past it is still read.
    task_state_expiry: dict[str, datetime] = field(default_factory=dict)
    _routes: list[tuple[Route, re.Pattern[str]]] = field(init=False, repr=False)

    def __post_init__(self) -> None:
        self._routes = [(route, compile_path(route.path)) for route in ROUTES]

    def build_client(self) -> Client:
        """Return a Task SDK client whose requests this object answers, without a network or retries."""
        client = _NoRetryClient(base_url=None, dry_run=True, token="", transport=httpx2.MockTransport(self))
        client.base_url = httpx2.URL("http://in-memory.invalid./")
        return client

    def __call__(self, request: httpx2.Request) -> httpx2.Response:
        requested_version = request.headers.get("airflow-api-version")
        if requested_version is not None and requested_version != API_VERSION:
            return _build_json_response(
                400,
                {
                    "reason": "unsupported_api_version",
                    "message": f"The in-memory Execution API speaks version {API_VERSION}, not {requested_version}",
                },
            )
        for route, pattern in self._routes:
            if route.method != request.method or not (match := pattern.fullmatch(request.url.path)):
                continue
            if route.handler is None:
                return self._refuse(request, route, route.operation)
            params = match.groupdict()
            if "task_instance_id" in params and not self._is_own(params["task_instance_id"]):
                return _build_json_response(
                    404, {**_NOT_FOUND, "message": f"Task instance {params['task_instance_id']} not found"}
                )
            self.answered_routes.add(route.name)
            handler: Callable[[httpx2.Request, dict[str, str]], httpx2.Response] = getattr(
                self, route.handler
            )
            try:
                return handler(request, params)
            except (ValidationError, json.JSONDecodeError) as error:
                return _build_json_response(422, {"reason": "invalid_request", "message": str(error)})
        return self._refuse(request, None, f"{request.method} {request.url.path}")

    def _is_own(self, ti_id: str) -> bool:
        try:
            return self.ti_id is None or UUID(ti_id) == self.ti_id
        except ValueError:
            return False

    def _refuse(self, request: httpx2.Request, route: Route | None, operation: str) -> httpx2.Response:
        refused = RefusedRequest(
            operation=operation,
            route=route.name if route else None,
            method=request.method,
            path=request.url.path,
        )
        self.refused.append(refused)
        return _build_json_response(
            501,
            {
                "reason": "not_supported",
                "message": f"The in-memory Execution API does not support: {refused}",
                "operation": operation,
                "route": refused.route,
            },
        )

    # Task instance

    def _start(self, request: httpx2.Request, params: dict[str, str]) -> httpx2.Response:
        payload = TIEnterRunningPayload.model_validate_json(request.content)
        if self._started is None:
            self._started = payload
        elif (payload.hostname, payload.unixname, payload.pid) != (
            self._started.hostname,
            self._started.unixname,
            self._started.pid,
        ):
            # The same process asking again is answered again, as the real server does for a lost response.
            return _build_json_response(
                409,
                {
                    "reason": "invalid_state",
                    "message": "TI was not in a state where it could be marked as running",
                    "previous_state": "running",
                },
            )
        return httpx2.Response(200, headers=_JSON_HEADERS, content=self.run_context.model_dump_json())

    def _report_state(self, request: httpx2.Request, params: dict[str, str]) -> httpx2.Response:
        body = json.loads(request.content)
        payload = _STATE_PAYLOADS.get(body.get("state"), TITerminalStatePayload).model_validate_json(
            request.content
        )
        self.outcome = TaskOutcome(
            state=str(body["state"]), payload=payload, end_date=getattr(payload, "end_date", None)
        )
        return _build_empty_response(204)

    def _record_heartbeat(self, request: httpx2.Request, params: dict[str, str]) -> httpx2.Response:
        TIHeartbeatInfo.model_validate_json(request.content)
        # An attempt that has ended is let to finish: the supervisor treats a refused heartbeat as an order to
        # kill the process, which would turn a reported success into a termination.
        self.heartbeats += 1
        return _build_empty_response(204)

    def _set_rendered_fields(self, request: httpx2.Request, params: dict[str, str]) -> httpx2.Response:
        self.rendered_fields = json.loads(request.content)
        return _build_json_response(201, {"message": "Rendered task instance fields successfully set"})

    def _set_rendered_map_index(self, request: httpx2.Request, params: dict[str, str]) -> httpx2.Response:
        self.rendered_map_index = json.loads(request.content)
        return _build_empty_response(204)

    def _skip_downstream(self, request: httpx2.Request, params: dict[str, str]) -> httpx2.Response:
        self.skipped_downstream.extend(json.loads(request.content)["tasks"])
        return _build_empty_response(204)

    def _validate_assets(self, request: httpx2.Request, params: dict[str, str]) -> httpx2.Response:
        return _build_json_response(200, {"inactive_assets": []})

    def _get_previous_success(self, request: httpx2.Request, params: dict[str, str]) -> httpx2.Response:
        return httpx2.Response(200, headers=_JSON_HEADERS, content=self.previous_success.model_dump_json())

    # XCom

    def _build_xcom_key(self, params: dict[str, str], map_index: int) -> _XComKey:
        return params["dag_id"], params["run_id"], params["task_id"], params["key"], map_index

    def _list_xcoms(self, params: dict[str, str]) -> list[Any]:
        """Return the XComs of every map index of the task the request names, in map index order."""
        wanted = (params["dag_id"], params["run_id"], params["task_id"], params["key"])
        return [
            value for key, value in sorted(self.xcoms.items(), key=lambda item: item[0]) if key[:4] == wanted
        ]

    def _refuse_xcom_scope(self, request: httpx2.Request) -> httpx2.Response | None:
        """Refuse a read of another Dag run's or loop iteration's XCom: this API has one run and no loop."""
        query = request.url.params
        for name, operation in (
            ("include_prior_dates", "read an XCom of an earlier Dag run"),
            ("previous_iteration", "read an XCom of a previous loop iteration"),
            ("region_id", "read an XCom inside a loop region"),
            ("region_index", "read an XCom inside a loop region"),
        ):
            if query.get(name) not in (None, "", "false", "False"):
                return self._refuse(request, None, operation)
        return None

    def _get_xcom(self, request: httpx2.Request, params: dict[str, str]) -> httpx2.Response:
        if (refusal := self._refuse_xcom_scope(request)) is not None:
            return refusal
        map_index = _get_int(request, "map_index")
        key = self._build_xcom_key(params, -1 if map_index is None else map_index)
        if key in self.xcoms:
            return _build_json_response(200, {"key": params["key"], "value": self.xcoms[key]})
        if map_index is None and self._list_xcoms(params):
            # A mapped task is read as its slice, as the real server redirects it.
            return httpx2.Response(
                307, headers={**_JSON_HEADERS, "location": f"{request.url.path}/slice"}, content=b""
            )
        self.missing_xcoms.append(key)
        return _build_json_response(404, _NOT_FOUND)

    def _get_xcom_slice(self, request: httpx2.Request, params: dict[str, str]) -> httpx2.Response:
        if (refusal := self._refuse_xcom_scope(request)) is not None:
            return refusal
        selected = slice(_get_int(request, "start"), _get_int(request, "stop"), _get_int(request, "step"))
        values = self._list_xcoms(params)
        if not values:
            self.missing_xcoms.append(self._build_xcom_key(params, -1))
        return _build_json_response(200, values[selected])

    def _get_xcom_item(self, request: httpx2.Request, params: dict[str, str]) -> httpx2.Response:
        if (refusal := self._refuse_xcom_scope(request)) is not None:
            return refusal
        # A key that ends in "/item/<text>" reaches this route on the real server too, which refuses the offset.
        if not re.fullmatch(r"-?\d+", params["offset"]):
            return _build_json_response(
                422, {"reason": "invalid_request", "message": "offset is not an integer"}
            )
        values = self._list_xcoms(params)
        offset = int(params["offset"])
        if -len(values) <= offset < len(values):
            return _build_json_response(200, values[offset])
        return _build_json_response(404, _NOT_FOUND)

    def _count_xcoms(self, request: httpx2.Request, params: dict[str, str]) -> httpx2.Response:
        if (refusal := self._refuse_xcom_scope(request)) is not None:
            return refusal
        count = len(self._list_xcoms(params))
        return httpx2.Response(200, headers={**_JSON_HEADERS, "Content-Range": f"map_indexes {count}"})

    def _set_xcom(self, request: httpx2.Request, params: dict[str, str]) -> httpx2.Response:
        if (mapped_length := _get_int(request, "mapped_length")) is not None:
            if params["key"] != BaseXCom.XCOM_RETURN_KEY:
                return _build_json_response(
                    400,
                    {
                        "reason": "invalid_mapped_length_key",
                        "message": f"mapped_length is only valid for the {BaseXCom.XCOM_RETURN_KEY!r} key.",
                    },
                )
            if mapped_length > conf.getint("core", "max_map_length", fallback=1024):
                return _build_json_response(
                    400,
                    {
                        "reason": "unmappable_return_value_length",
                        "message": "pushed value is too large to map as a downstream's dependency",
                    },
                )
        map_index = _get_int(request, "map_index")
        # The client sends no body for a value of None, which the real route reads as a null value.
        self.xcoms[self._build_xcom_key(params, -1 if map_index is None else map_index)] = (
            json.loads(request.content) if request.content else None
        )
        return _build_json_response(201, {"message": "XCom successfully set"})

    def _delete_xcom(self, request: httpx2.Request, params: dict[str, str]) -> httpx2.Response:
        map_index = _get_int(request, "map_index")
        key = self._build_xcom_key(params, -1 if map_index is None else map_index)
        self.xcoms.pop(key, None)
        return _build_json_response(200, {"message": f"XCom with key: {params['key']} successfully deleted."})

    # Connections and Variables

    def _get_connection(self, request: httpx2.Request, params: dict[str, str]) -> httpx2.Response:
        if (connection := self.connections.get(params["connection_id"])) is None:
            return _build_json_response(404, _NOT_FOUND)
        return httpx2.Response(200, headers=_JSON_HEADERS, content=connection.model_dump_json(by_alias=True))

    def _list_variable_keys(self, request: httpx2.Request, params: dict[str, str]) -> httpx2.Response:
        prefix = request.url.params.get("prefix", "")
        offset = _get_int(request, "offset") or 0
        limit = _get_int(request, "limit")
        keys = sorted(key for key in self.variables if key.startswith(prefix))
        page = keys[offset:] if limit is None else keys[offset : offset + limit]
        return _build_json_response(200, {"keys": page, "total_entries": len(keys)})

    def _get_variable(self, request: httpx2.Request, params: dict[str, str]) -> httpx2.Response:
        key = params["variable_key"]
        if key not in self.variables:
            return _build_json_response(404, _NOT_FOUND)
        return _build_json_response(200, {"key": key, "value": self.variables[key]})

    def _set_variable(self, request: httpx2.Request, params: dict[str, str]) -> httpx2.Response:
        self.variables[params["variable_key"]] = VariablePostBody.model_validate_json(request.content).val
        return _build_json_response(201, {"message": "Variable successfully set"})

    def _delete_variable(self, request: httpx2.Request, params: dict[str, str]) -> httpx2.Response:
        self.variables.pop(params["variable_key"], None)
        return _build_empty_response(204)

    # Task state store

    def _get_task_state(self, request: httpx2.Request, params: dict[str, str]) -> httpx2.Response:
        value = self.task_state.get(params["key"])
        if value is None:
            return _build_json_response(404, _NOT_FOUND)
        return _build_json_response(200, {"value": value})

    def _set_task_state(self, request: httpx2.Request, params: dict[str, str]) -> httpx2.Response:
        body = TaskStateStorePutBody.model_validate_json(request.content)
        self.task_state[params["key"]] = body.value
        if body.expires_at is None:
            self.task_state_expiry.pop(params["key"], None)
        else:
            self.task_state_expiry[params["key"]] = body.expires_at
        return _build_empty_response(204)

    def _delete_task_state(self, request: httpx2.Request, params: dict[str, str]) -> httpx2.Response:
        self._forget_task_state(params["key"])
        return _build_empty_response(204)

    def _clear_task_state(self, request: httpx2.Request, params: dict[str, str]) -> httpx2.Response:
        self.task_state.clear()
        self.task_state_expiry.clear()
        return _build_empty_response(204)

    def _forget_task_state(self, key: str) -> None:
        self.task_state.pop(key, None)
        self.task_state_expiry.pop(key, None)


def _get_int(request: httpx2.Request, name: str) -> int | None:
    value = request.url.params.get(name)
    return None if value is None else int(value)


def _build_json_response(status: int, body: Any) -> httpx2.Response:
    # The real server wraps an error in ``detail``; the client reads that.
    content = {"detail": body} if status >= 400 else body
    return httpx2.Response(status, headers=_JSON_HEADERS, content=json.dumps(content))


def _build_empty_response(status: int) -> httpx2.Response:
    return httpx2.Response(status, headers={"airflow-api-version": API_VERSION})
