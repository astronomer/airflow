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
import os
import time
import urllib.request
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from operator import attrgetter
from typing import TYPE_CHECKING

import boto3
import gcsfs.core
import google.cloud.storage as storage
import s3fs
from google.auth.credentials import AnonymousCredentials
from moto.server import ThreadedMotoServer
from testcontainers.core.config import testcontainers_config
from testcontainers.core.container import DockerContainer

if TYPE_CHECKING:
    from fsspec import AbstractFileSystem

# Breeze pre-pulls this image in CI: keep TESTCONTAINERS_IMAGES_BY_PROVIDER on the same tag.
FAKE_GCS_IMAGE = "fsouza/fake-gcs-server:1.56.1"

# As in providers/mongo/tests/conftest.py: in CI, ryuk can reap a container that the tests still use.
# Set on the config object: testcontainers 4.12 reads the environment variable only when imported.
if os.environ.get("CI", "").lower() == "true" or os.environ.get("GITHUB_ACTIONS", "").lower() == "true":
    testcontainers_config.ryuk_disabled = True


@dataclass(frozen=True)
class EmulatedService:
    """A running server, its bucket, and the Airflow connection that reaches it."""

    scheme: str
    bucket: str
    endpoint: str
    connection: dict
    # Each fsspec backend keeps the server address in its own attribute.
    read_endpoint: Callable[[AbstractFileSystem], str]
    # Write and list keys with the vendor's SDK, not through fsspec.
    put_object: Callable[[str, bytes], object]
    list_keys: Callable[[str], list[str]]
    # Compared with ``type(...) is``: gcsfs's other class subclasses the core one.
    fs_class: type[AbstractFileSystem]
    # ``(dotted name, value)`` pairs to patch while a test uses the server.
    overrides: tuple[tuple[str, object], ...] = ()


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
        client = build_s3_client(endpoint)
        client.create_bucket(Bucket=bucket)
        connection = {
            "conn_type": "aws",
            "login": "testing",
            "password": "testing",
            "extra": {"endpoint_url": endpoint, "region_name": "us-east-1"},
        }
        yield EmulatedService(
            "s3",
            bucket,
            endpoint,
            connection,
            attrgetter("endpoint_url"),
            put_object=lambda key, body: client.put_object(Bucket=bucket, Key=key, Body=body),
            list_keys=lambda prefix: [
                item["Key"]
                for item in client.list_objects_v2(Bucket=bucket, Prefix=prefix).get("Contents", [])
            ],
            fs_class=s3fs.S3FileSystem,
        )
    finally:
        server.stop()
        logger.setLevel(level)


def _wait_until_ready(container: DockerContainer, endpoint: str, timeout: float = 30) -> None:
    deadline = time.monotonic() + timeout
    while True:
        try:
            with urllib.request.urlopen(f"{endpoint}/storage/v1/b", timeout=2):
                return
        except OSError as e:
            if time.monotonic() > deadline:
                logs = b"".join(container.get_logs()).decode(errors="replace")
                raise RuntimeError(f"{endpoint} did not answer in {timeout}s:\n{logs[-4000:]}") from e
            time.sleep(0.2)


@contextmanager
def serve_gcs() -> Iterator[EmulatedService]:
    """Run fake-gcs-server in a container, with one empty bucket."""
    container = (
        DockerContainer(FAKE_GCS_IMAGE).with_command("-scheme http -backend memory").with_exposed_ports(4443)
    )
    with container:
        # Ask for the address: inside Breeze the container is a sibling, not on localhost.
        endpoint = f"http://{container.get_container_host_ip()}:{container.get_exposed_port(4443)}"
        _wait_until_ready(container, endpoint)
        client = storage.Client(
            project="test", credentials=AnonymousCredentials(), client_options={"api_endpoint": endpoint}
        )
        bucket = client.create_bucket("workspace-tests")
        connection = {
            "conn_type": "google_cloud_platform",
            "extra": {"is_anonymous": True, "gcs.endpoint": endpoint},
        }
        yield EmulatedService(
            "gs",
            bucket.name,
            endpoint,
            connection,
            attrgetter("_location"),
            put_object=lambda key, body: bucket.blob(key).upload_from_string(body),
            list_keys=lambda prefix: [blob.name for blob in client.list_blobs(bucket, prefix=prefix)],
            fs_class=gcsfs.core.GCSFileSystem,
            # gcsfs makes GCSFileSystem its hierarchical-namespace class by default, which asks for the
            # bucket layout over an API this server does not have, and waits for it on each operation.
            overrides=(("gcsfs.GCSFileSystem", gcsfs.core.GCSFileSystem),),
        )
