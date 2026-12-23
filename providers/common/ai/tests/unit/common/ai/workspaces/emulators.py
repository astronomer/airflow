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
"""Local servers that stand in for object stores in the workspace tests."""

from __future__ import annotations

import logging
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from operator import attrgetter
from typing import TYPE_CHECKING

import boto3
from moto.server import ThreadedMotoServer

if TYPE_CHECKING:
    from fsspec import AbstractFileSystem


@dataclass(frozen=True)
class EmulatedService:
    """A running server, its bucket, and the Airflow connection that reaches it."""

    scheme: str
    bucket: str
    endpoint: str
    connection: dict
    # Each fsspec backend keeps the server address in its own attribute.
    read_endpoint: Callable[[AbstractFileSystem], str]


def build_s3_client(endpoint: str):
    """Build a boto3 client that talks to the server without going through s3fs."""
    return boto3.client(
        "s3",
        endpoint_url=endpoint,
        region_name="us-east-1",
        aws_access_key_id="testing",
        aws_secret_access_key="testing",
    )


@contextmanager
def serve_s3() -> Iterator[EmulatedService]:
    """Run moto's S3 on a free local port, with one empty bucket."""
    server = ThreadedMotoServer(ip_address="127.0.0.1", port=0, verbose=False)
    # ``verbose=False`` does not stop werkzeug from logging every request.
    logger = logging.getLogger("werkzeug")
    level = logger.level
    logger.setLevel(logging.ERROR)
    server.start()
    try:
        endpoint = f"http://127.0.0.1:{server.get_host_and_port()[1]}"
        bucket = "workspace-tests"
        build_s3_client(endpoint).create_bucket(Bucket=bucket)
        connection = {
            "conn_type": "aws",
            "login": "testing",
            "password": "testing",
            "extra": {"endpoint_url": endpoint, "region_name": "us-east-1"},
        }
        yield EmulatedService("s3", bucket, endpoint, connection, attrgetter("endpoint_url"))
    finally:
        server.stop()
        logger.setLevel(level)
