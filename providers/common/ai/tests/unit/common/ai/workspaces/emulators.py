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

import base64
import logging
import os
import secrets
import time
import urllib.error
import urllib.request
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from operator import attrgetter
from typing import TYPE_CHECKING

import adlfs
import boto3
import gcsfs.core
import google.cloud.storage as storage
import s3fs
from azure.storage.blob import BlobServiceClient
from google.auth.credentials import AnonymousCredentials
from moto.server import ThreadedMotoServer
from testcontainers.core.config import testcontainers_config
from testcontainers.core.container import DockerContainer

if TYPE_CHECKING:
    from fsspec import AbstractFileSystem

# Breeze pre-pulls this image in CI: keep TESTCONTAINERS_IMAGES_BY_PROVIDER on the same tag.
FAKE_GCS_IMAGE = "fsouza/fake-gcs-server:1.56.1"
# Breeze pre-pulls this image in CI too, from the same list.
AZURITE_IMAGE = "mcr.microsoft.com/azure-storage/azurite:3.38.0"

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
    # Write and list keys with the vendor's SDK, not through fsspec. ``put_object(key, body)``; the
    # Azurite one also takes ``metadata``.
    put_object: Callable[..., object]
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


def _wait_until_ready(
    container: DockerContainer, url: str, timeout: float = 30, *, accept_error_status: bool = False
) -> None:
    deadline = time.monotonic() + timeout
    while True:
        try:
            with urllib.request.urlopen(url, timeout=2):
                return
        except OSError as e:
            if accept_error_status and isinstance(e, urllib.error.HTTPError):
                return
            if time.monotonic() > deadline:
                logs = b"".join(container.get_logs()).decode(errors="replace")
                raise RuntimeError(f"{url} did not answer in {timeout}s:\n{logs[-4000:]}") from e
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
        _wait_until_ready(container, f"{endpoint}/storage/v1/b")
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


@contextmanager
def serve_azurite() -> Iterator[EmulatedService]:
    """Run Azurite's blob service in a container, with one empty blob container."""
    account = "devstoreaccount1"
    account_key = base64.b64encode(secrets.token_bytes(64)).decode()
    container = (
        DockerContainer(AZURITE_IMAGE)
        # Without --disableProductStyleUrl, a request to a host name other than localhost, as inside
        # Breeze, is refused as a bad request.
        .with_command("azurite-blob --blobHost 0.0.0.0 --inMemoryPersistence --disableProductStyleUrl")
        .with_env("AZURITE_ACCOUNTS", f"{account}:{account_key}")
        .with_exposed_ports(10000)
    )
    with container:
        endpoint = f"http://{container.get_container_host_ip()}:{container.get_exposed_port(10000)}/{account}"
        # An unsigned request gets an error status, which still shows that the server is up.
        _wait_until_ready(container, endpoint, accept_error_status=True)
        connection_string = (
            f"DefaultEndpointsProtocol=http;AccountName={account};AccountKey={account_key};"
            f"BlobEndpoint={endpoint};"
        )
        client = BlobServiceClient.from_connection_string(connection_string)
        blobs = client.create_container("workspace-tests")
        yield EmulatedService(
            "abfs",
            blobs.container_name,
            endpoint,
            {"conn_type": "wasb", "extra": {"connection_string": connection_string}},
            lambda fs: fs.service_client.url.rstrip("/"),
            put_object=lambda key, body, metadata=None: blobs.upload_blob(
                key, body, overwrite=True, metadata=metadata
            ),
            list_keys=lambda prefix: [blob.name for blob in blobs.list_blobs(name_starts_with=prefix)],
            fs_class=adlfs.AzureBlobFileSystem,
        )
