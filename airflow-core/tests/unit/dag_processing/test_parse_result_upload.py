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

import gzip
from unittest import mock

import pytest
from uuid6 import uuid7

from airflow.api_fastapi.execution_api.datamodels.dag_parsing import DagParseResultBody
from airflow.dag_processing.parse_result_upload import (
    GZIP_THRESHOLD_BYTES,
    PublicationTooLargeError,
    encode_parse_result,
)


def make_body(source: str) -> DagParseResultBody:
    return DagParseResultBody(
        attempt_id=uuid7(),
        dispatch_sequence=3,
        bundle_name="bundle",
        relative_fileloc="dag.py",
        bundle_version="v1",
        bundle_revision=uuid7(),
        parse_duration=0.5,
        serialized_dags=[],
        source_codes=[],
        dag_source_indexes={},
        import_errors={"dag.py": source},
    )


@pytest.mark.parametrize(
    ("source", "compress", "gzipped"),
    [
        pytest.param("x" * 100, True, False, id="small"),
        pytest.param("x" * GZIP_THRESHOLD_BYTES, True, True, id="large"),
        pytest.param("x" * GZIP_THRESHOLD_BYTES, False, False, id="server-without-gzip"),
    ],
)
def test_encodes_once_compressing_only_large_results_gzip_shrinks(source, compress, gzipped):
    body = make_body(source)
    plain = body.model_dump_json().encode()

    upload = encode_parse_result(body, compress=compress)

    assert upload.gzipped is gzipped
    assert upload.content == (gzip.compress(plain, compresslevel=1, mtime=0) if gzipped else plain)
    assert upload.get_json() == plain
    assert upload.decode() == body
    assert (
        upload.attempt_id,
        upload.dispatch_sequence,
        upload.bundle_name,
        upload.relative_fileloc,
        upload.bundle_version,
        upload.bundle_revision,
        upload.parse_duration,
    ) == (
        body.attempt_id,
        body.dispatch_sequence,
        body.bundle_name,
        body.relative_fileloc,
        body.bundle_version,
        body.bundle_revision,
        body.parse_duration,
    )


@pytest.mark.parametrize("compress", [False, True])
def test_refuses_a_result_over_the_decoded_limit(compress):
    body = make_body("x" * GZIP_THRESHOLD_BYTES)
    size = len(body.model_dump_json().encode())

    with mock.patch("airflow.dag_processing.parse_result_upload.MAX_PUBLICATION_BYTES", size - 1):
        with pytest.raises(PublicationTooLargeError):
            encode_parse_result(body, compress=compress)
    with mock.patch("airflow.dag_processing.parse_result_upload.MAX_PUBLICATION_BYTES", size):
        assert encode_parse_result(body, compress=compress).get_json() == body.model_dump_json().encode()


@mock.patch.object(gzip, "compress", autospec=True)
def test_keeps_plain_json_when_gzip_does_not_shrink_it(compress):
    body = make_body("x" * GZIP_THRESHOLD_BYTES)
    plain = body.model_dump_json().encode()
    compress.return_value = b"g" * len(plain)

    upload = encode_parse_result(body, compress=True)

    compress.assert_called_once_with(plain, compresslevel=1, mtime=0)
    assert not upload.gzipped
    assert upload.content == plain
