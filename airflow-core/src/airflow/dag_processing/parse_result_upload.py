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
"""Encode parse results once for upload and retries."""

from __future__ import annotations

import gzip
from uuid import UUID

import attrs

from airflow.api_fastapi.execution_api.datamodels.dag_parsing import MAX_PUBLICATION_BYTES, DagParseResultBody

# Skip small results. Level 1 keeps CPU cost low on large, repetitive serialized Dags.
GZIP_THRESHOLD_BYTES = 64 * 1024
GZIP_LEVEL = 1


class PublicationTooLargeError(ValueError):
    """The uncompressed JSON exceeds the publication limit."""

    def __init__(self, size: int, limit: int) -> None:
        super().__init__(f"The parse result is {size} bytes, over the {limit}-byte publication limit")
        self.size = size
        self.limit = limit


@attrs.frozen
class ParseResultUpload:
    """Retain one copy of the request body and the metadata needed for retries and rejection reports."""

    attempt_id: UUID
    dispatch_sequence: int
    bundle_version: str | None
    bundle_revision: UUID | None
    parse_duration: float
    content: bytes = attrs.field(repr=False)
    gzipped: bool
    decoded_size: int

    def get_json(self) -> bytes:
        """Return plain JSON for servers without gzip support."""
        return gzip.decompress(self.content) if self.gzipped else self.content


def encode_parse_result(
    body: DagParseResultBody, *, compress: bool, max_bytes: int = MAX_PUBLICATION_BYTES
) -> ParseResultUpload:
    """Check the JSON size before compression and keep gzip only if it saves space."""
    encoded = body.__pydantic_serializer__.to_json(body)
    decoded_size = len(encoded)
    if decoded_size > max_bytes:
        raise PublicationTooLargeError(decoded_size, max_bytes)
    gzipped = False
    if compress and decoded_size >= GZIP_THRESHOLD_BYTES:
        packed = gzip.compress(encoded, compresslevel=GZIP_LEVEL, mtime=0)
        if len(packed) < decoded_size:
            encoded, gzipped = packed, True
    return ParseResultUpload(
        attempt_id=body.attempt_id,
        dispatch_sequence=body.dispatch_sequence,
        bundle_version=body.bundle_version,
        bundle_revision=body.bundle_revision,
        parse_duration=body.parse_duration,
        content=encoded,
        gzipped=gzipped,
        decoded_size=decoded_size,
    )
