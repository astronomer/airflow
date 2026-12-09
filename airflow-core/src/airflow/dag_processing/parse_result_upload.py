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
"""A parse result encoded once for every send to the Execution API."""

from __future__ import annotations

import gzip
from uuid import UUID

import attrs

from airflow.api_fastapi.execution_api.datamodels.dag_parsing import MAX_PUBLICATION_BYTES, DagParseResultBody

GZIP_THRESHOLD_BYTES = 64 * 1024
"""
Smallest encoded result sent gzip-compressed.

Ordinary files encode to a few KiB and stay plain JSON. Large Dags and factories encode to hundreds of KiB
or more, where level 1 compresses serialized Dags 20-35x at about 1.5 microseconds per KiB.
"""

GZIP_LEVEL = 1
"""Level 6 costs twice the processor CPU of level 1 to shrink an already-compressed body by 10-50%."""


class PublicationTooLargeError(ValueError):
    """The encoded result is over the decoded publication limit, so the API would refuse it."""

    def __init__(self, size: int, limit: int) -> None:
        super().__init__(f"The parse result is {size} bytes, over the {limit}-byte publication limit")
        self.size = size
        self.limit = limit


@attrs.frozen
class ParseResultUpload:
    """
    A parse result's request body and the fields the manager reads while it is pending.

    The model and its plain JSON are dropped once encoded, so a retained upload holds a single copy.
    """

    attempt_id: UUID
    dispatch_sequence: int
    bundle_name: str
    relative_fileloc: str
    bundle_version: str | None
    bundle_revision: UUID | None
    parse_duration: float
    content: bytes = attrs.field(repr=False)
    gzipped: bool
    decoded_size: int

    def get_json(self) -> bytes:
        """Return the body as plain JSON, for a server that does not accept compressed requests."""
        return gzip.decompress(self.content) if self.gzipped else self.content

    def decode(self) -> DagParseResultBody:
        return DagParseResultBody.model_validate_json(self.get_json())


def encode_parse_result(
    body: DagParseResultBody, *, compress: bool, max_bytes: int = MAX_PUBLICATION_BYTES
) -> ParseResultUpload:
    """
    Encode a result once; raise ``PublicationTooLargeError`` if its JSON is over ``max_bytes``.

    A large result is compressed when ``compress`` is set and gzip makes it smaller.
    """
    encoded = body.__pydantic_serializer__.to_json(body)
    decoded_size = len(encoded)
    if decoded_size > max_bytes:
        raise PublicationTooLargeError(decoded_size, max_bytes)
    gzipped = False
    if compress and len(encoded) >= GZIP_THRESHOLD_BYTES:
        packed = gzip.compress(encoded, compresslevel=GZIP_LEVEL, mtime=0)
        if len(packed) < len(encoded):
            encoded, gzipped = packed, True
    return ParseResultUpload(
        attempt_id=body.attempt_id,
        dispatch_sequence=body.dispatch_sequence,
        bundle_name=body.bundle_name,
        relative_fileloc=body.relative_fileloc,
        bundle_version=body.bundle_version,
        bundle_revision=body.bundle_revision,
        parse_duration=body.parse_duration,
        content=encoded,
        gzipped=gzipped,
        decoded_size=decoded_size,
    )
