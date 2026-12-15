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
"""Tests of the behaviour of the in-memory Execution API that no real server answers the same way."""

from __future__ import annotations

import json
import os
from datetime import UTC, datetime, timedelta
from uuid import uuid4

import httpx2
import pytest

from airflow.sdk.api.client import ServerResponseError
from airflow.sdk.api.datamodels._generated import (
    API_VERSION,
    DagRun,
    DagRunState,
    DagRunType,
    TIRunContext,
)
from airflow.sdk.testing._execution_api import ROUTES, InMemoryExecutionAPI

NOW = datetime(2026, 12, 15, 9, 0, tzinfo=UTC)


@pytest.fixture
def api() -> InMemoryExecutionAPI:
    dag_run = DagRun(
        dag_id="dag",
        run_id="run",
        logical_date=NOW,
        data_interval_start=NOW,
        data_interval_end=NOW,
        run_after=NOW,
        start_date=NOW,
        end_date=None,
        run_type=DagRunType.MANUAL,
        state=DagRunState.RUNNING,
        consumed_asset_events=[],
        partition_key=None,
    )
    return InMemoryExecutionAPI(
        run_context=TIRunContext(dag_run=dag_run, max_tries=0, should_retry=False), ti_id=uuid4()
    )


def test_a_route_that_is_not_supported_is_refused_by_the_operation_it_asks_for(api):
    client = api.build_client()

    with pytest.raises(ServerResponseError) as refusal:
        client.dag_runs.trigger("other", "run", logical_date=NOW)

    assert refusal.value.response.status_code == 501
    assert [(r.operation, r.route) for r in api.refused] == [
        ("trigger a Dag run", "POST /dag-runs/{dag_id}/{run_id}")
    ]
    assert str(api.refused[0]) == "trigger a Dag run (POST /dag-runs/{dag_id}/{run_id})"
    assert refusal.value.detail["operation"] == "trigger a Dag run"


def test_a_refusal_is_answered_once_the_client_does_not_retry_it(api):
    with pytest.raises(ServerResponseError):
        api.build_client().dag_runs.trigger("other", "run", logical_date=NOW)

    assert len(api.refused) == 1


def test_a_request_for_another_task_instance_is_not_found(api):
    with pytest.raises(ServerResponseError) as error:
        api.build_client().task_instances.start(uuid4(), os.getpid(), NOW)

    assert error.value.response.status_code == 404


def test_a_client_of_another_api_version_is_refused(api):
    request = httpx2.Request(
        "PUT",
        f"http://in-memory.invalid./task-instances/{api.ti_id}/heartbeat",
        headers={"airflow-api-version": "2020-01-01"},
        content=json.dumps({"hostname": "h", "pid": 1}),
    )

    response = api(request)

    assert response.status_code == 400
    assert response.headers["airflow-api-version"] == API_VERSION


def test_the_heartbeat_of_a_running_attempt_is_answered_and_counted(api):
    client = api.build_client()
    client.task_instances.start(api.ti_id, os.getpid(), NOW)

    client.task_instances.heartbeat(api.ti_id, pid=os.getpid())
    client.task_instances.heartbeat(api.ti_id, pid=os.getpid())

    assert api.heartbeats == 2


def test_a_read_of_an_xcom_nobody_wrote_is_recorded_so_the_caller_can_say_what_to_supply(api):
    client = api.build_client()
    client.task_instances.start(api.ti_id, os.getpid(), NOW)

    assert client.xcoms.get("dag", "run", "producer", "return_value").value is None

    assert api.missing_xcoms == [("dag", "run", "producer", "return_value", -1)]


def test_an_xcom_of_an_unmapped_task_is_read_as_a_sequence_of_one(api):
    client = api.build_client()
    client.task_instances.start(api.ti_id, os.getpid(), NOW)
    client.xcoms.set("dag", "run", "producer", "return_value", [1, 2])

    # What ``xcom_pull`` of one task asks for when it names no map index.
    assert client.xcoms.get_sequence_slice(
        "dag", "run", "producer", "return_value", None, None, None
    ).root == [[1, 2]]
    assert client.xcoms.head("dag", "run", "producer", "return_value").len == 1
    assert client.xcoms.get_sequence_item("dag", "run", "producer", "return_value", 0).root == [1, 2]
    assert api.missing_xcoms == []


def test_an_xcom_of_none_is_stored_though_the_client_sends_no_body_for_it(api):
    client = api.build_client()
    client.task_instances.start(api.ti_id, os.getpid(), NOW)

    client.xcoms.set("dag", "run", "task", "key", None)

    assert client.xcoms.get("dag", "run", "task", "key").value is None
    assert client.xcoms.get_sequence_slice("dag", "run", "task", "key", None, None, None).root == [None]
    assert api.missing_xcoms == []


def test_a_body_that_is_not_json_is_refused_as_the_real_server_refuses_it(api):
    request = httpx2.Request(
        "POST",
        "http://in-memory.invalid./xcoms/dag/run/task/key",
        content=b"{not json",
        headers={"airflow-api-version": API_VERSION},
    )

    assert api(request).status_code == 422


def test_a_slice_of_an_xcom_nobody_wrote_is_recorded_too(api):
    client = api.build_client()
    client.task_instances.start(api.ti_id, os.getpid(), NOW)

    # What ``xcom_pull`` of one task asks for.
    assert (
        client.xcoms.get_sequence_slice("dag", "run", "producer", "return_value", None, None, None).root == []
    )

    assert api.missing_xcoms == [("dag", "run", "producer", "return_value", -1)]


@pytest.mark.parametrize(
    "query",
    [
        pytest.param("include_prior_dates=true", id="earlier-run"),
        pytest.param("previous_iteration=true", id="previous-iteration"),
    ],
)
def test_an_xcom_of_another_run_or_iteration_is_refused_by_name(api, query):
    request = httpx2.Request(
        "GET",
        f"http://in-memory.invalid./xcoms/dag/run/producer/return_value?{query}",
        headers={"airflow-api-version": API_VERSION},
    )

    assert api(request).status_code == 501

    assert [r.operation for r in api.refused] == [
        {
            "include_prior_dates": "read an XCom of an earlier Dag run",
            "previous_iteration": "read an XCom of a previous loop iteration",
        }[query.split("=")[0]]
    ]


def test_a_delete_of_a_variable_or_an_xcom_that_is_not_there_succeeds_as_the_real_server_does(api):
    client = api.build_client()
    client.task_instances.start(api.ti_id, os.getpid(), NOW)

    client.variables.delete("nothing")
    client.xcoms.delete("dag", "run", "producer", "nothing")

    assert api.variables == {}
    assert api.xcoms == {}


@pytest.mark.parametrize(
    ("key", "mapped_length", "reason"),
    [
        pytest.param("return_value", 1024, None, id="at-the-limit"),
        pytest.param("return_value", 1025, "unmappable_return_value_length", id="above-the-limit"),
        pytest.param("other", 3, "invalid_mapped_length_key", id="another-key"),
    ],
)
def test_the_length_of_a_return_value_to_map_is_limited_as_the_real_server_limits_it(
    api, key, mapped_length, reason
):
    client = api.build_client()
    client.task_instances.start(api.ti_id, os.getpid(), NOW)

    if reason is None:
        client.xcoms.set("dag", "run", "producer", key, [1], mapped_length=mapped_length)
        assert api.xcoms == {("dag", "run", "producer", key, -1): [1]}
        return

    with pytest.raises(ServerResponseError) as refusal:
        client.xcoms.set("dag", "run", "producer", key, [1], mapped_length=mapped_length)

    assert refusal.value.response.status_code == 400
    assert refusal.value.detail["reason"] == reason
    assert api.xcoms == {}


def test_task_state_records_its_expiry_and_reads_a_key_past_it_as_the_real_store_does(api):
    client = api.build_client()
    client.task_instances.start(api.ti_id, os.getpid(), NOW)
    expired = NOW - timedelta(days=1)

    client.task_state_store.set(api.ti_id, "job", "42", expired)

    assert client.task_state_store.get(api.ti_id, "job").value == "42"
    assert api.task_state_expiry == {"job": expired}


def test_every_route_has_an_operation_a_refusal_names():
    assert all(route.operation for route in ROUTES)
    assert len({route.name for route in ROUTES}) == len(ROUTES)
