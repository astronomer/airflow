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
Contract test between the in-memory Execution API of the Task SDK and this tree's Execution API.

Both are used through the Task SDK's own client. Every scenario runs against each, and what the client
returns must be the same, so the in-memory API cannot drift from the routes it stands in for. Two more tests
fail when a route of the real API has no entry in the in-memory API's route list, and when an entry it
answers has no scenario.
"""

from __future__ import annotations

import os
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any
from uuid import UUID

import pytest
from fastapi.routing import APIRoute

from airflow.api_fastapi.execution_api.routes import execution_api_router
from airflow.api_fastapi.execution_api.versions import bundle
from airflow.models.connection import Connection
from airflow.models.dagrun import DagRun
from airflow.providers.standard.operators.empty import EmptyOperator
from airflow.providers.standard.operators.python import PythonOperator
from airflow.sdk.api.client import Client, ServerResponseError
from airflow.sdk.api.datamodels._generated import (
    API_VERSION,
    ConnectionResponse,
    DagRun as DagRunPayload,
    DagRunState,
    DagRunType,
    TerminalStateNonSuccess,
    TIRunContext,
)
from airflow.sdk.exceptions import TaskAlreadyRunningError
from airflow.sdk.execution_time.comms import DeferTask, RescheduleTask, SkipDownstreamTasks
from airflow.sdk.testing._execution_api import ROUTES, InMemoryExecutionAPI
from airflow.utils.state import TaskInstanceState

from tests_common.test_utils.api_fastapi import iter_api_routes
from tests_common.test_utils.db import clear_db_connections, clear_db_variables

pytestmark = pytest.mark.db_test

DAG_ID = "contract_dag"
RUN_ID = "contract_run"
TASK_ID = "contract_task"
MAPPED_TASK_ID = "contract_mapped"
DOWNSTREAM_TASK_ID = "contract_downstream"
NOW = datetime(2026, 12, 15, 9, 0, tzinfo=UTC)
# The field is spelled ``schema`` on the wire, which a pydantic model of this name cannot take as a keyword.
CONNECTION = ConnectionResponse.model_validate(
    {
        "conn_id": "contract_conn",
        "conn_type": "http",
        "host": "example.invalid",
        "schema": "https",
        "login": "user",
        "password": "secret",
        "port": 8443,
        "extra": '{"verify": false}',
    }
)


@dataclass
class World:
    """What a scenario runs against: a client, the task instance it is for, and how that ended."""

    client: Client
    ti_id: UUID
    final_state: Callable[[], str | None]


Scenario = Callable[[World], list[Any]]


def start(world: World) -> None:
    world.client.task_instances.start(world.ti_id, os.getpid(), NOW)


def scenario_start(world: World) -> list[Any]:
    context = world.client.task_instances.start(world.ti_id, os.getpid(), NOW)
    observed: list[Any] = [
        context.max_tries,
        context.should_retry,
        context.dag_run.dag_id,
        context.dag_run.run_id,
        context.dag_run.run_type,
        context.dag_run.state,
        context.dag_run.conf,
    ]
    # The same process asking again is answered again; another is told the task instance is running.
    observed.append(world.client.task_instances.start(world.ti_id, os.getpid(), NOW).max_tries)
    with pytest.raises(TaskAlreadyRunningError):
        world.client.task_instances.start(world.ti_id, os.getpid() + 1, NOW)
    return observed


def observe_refusal(call: Callable[[], Any]) -> list[Any]:
    """Return how the server answered a call the client may see refused: its status and what it said."""
    try:
        call()
    except ServerResponseError as error:
        return [error.response.status_code, error.detail]
    return ["accepted"]


def scenario_xcom(world: World) -> list[Any]:
    start(world)
    xcoms = world.client.xcoms
    observed = [xcoms.get(DAG_ID, RUN_ID, TASK_ID, "return_value")]
    xcoms.set(DAG_ID, RUN_ID, TASK_ID, "return_value", {"total": [1, 2], "name": "x"})
    xcoms.set(DAG_ID, RUN_ID, TASK_ID, "nested/key", "slashed")
    # The client sends no body for a value of None.
    xcoms.set(DAG_ID, RUN_ID, TASK_ID, "nothing", None)
    observed += [
        xcoms.get(DAG_ID, RUN_ID, TASK_ID, "return_value"),
        xcoms.get(DAG_ID, RUN_ID, TASK_ID, "nested/key"),
        xcoms.get(DAG_ID, RUN_ID, TASK_ID, "nothing"),
        xcoms.get_sequence_slice(DAG_ID, RUN_ID, TASK_ID, "nothing", None, None, None),
        xcoms.get(DAG_ID, RUN_ID, TASK_ID, "missing"),
    ]
    # What ``xcom_pull`` of one task asks for when it names no map index.
    observed += [
        xcoms.get_sequence_slice(DAG_ID, RUN_ID, TASK_ID, "return_value", None, None, None),
        xcoms.get_sequence_slice(DAG_ID, RUN_ID, TASK_ID, "missing", None, None, None),
        xcoms.head(DAG_ID, RUN_ID, TASK_ID, "return_value"),
        xcoms.get_sequence_item(DAG_ID, RUN_ID, TASK_ID, "return_value", 0),
        xcoms.get_sequence_item(DAG_ID, RUN_ID, TASK_ID, "return_value", -1),
        xcoms.get_sequence_item(DAG_ID, RUN_ID, TASK_ID, "return_value", 1),
    ]
    xcoms.delete(DAG_ID, RUN_ID, TASK_ID, "return_value")
    observed.append(xcoms.get(DAG_ID, RUN_ID, TASK_ID, "return_value"))
    observed.append(xcoms.delete(DAG_ID, RUN_ID, TASK_ID, "missing"))
    # The length the scheduler may expand a return value to is 1024 unless a deployment says otherwise.
    observed += [
        observe_refusal(lambda: xcoms.set(DAG_ID, RUN_ID, TASK_ID, "return_value", [1], mapped_length=3)),
        observe_refusal(lambda: xcoms.set(DAG_ID, RUN_ID, TASK_ID, "return_value", [1], mapped_length=1025)),
        observe_refusal(lambda: xcoms.set(DAG_ID, RUN_ID, TASK_ID, "other", [1], mapped_length=3)),
    ]
    return observed


def scenario_xcom_mapped(world: World) -> list[Any]:
    start(world)
    xcoms = world.client.xcoms
    for index, value in enumerate(["a", "b", "c"]):
        xcoms.set(DAG_ID, RUN_ID, MAPPED_TASK_ID, "return_value", value, map_index=index)
    return [
        xcoms.get(DAG_ID, RUN_ID, MAPPED_TASK_ID, "return_value"),
        xcoms.get(DAG_ID, RUN_ID, MAPPED_TASK_ID, "return_value", map_index=1),
        xcoms.get(DAG_ID, RUN_ID, MAPPED_TASK_ID, "return_value", map_index=3),
        xcoms.head(DAG_ID, RUN_ID, MAPPED_TASK_ID, "return_value"),
        xcoms.get_sequence_item(DAG_ID, RUN_ID, MAPPED_TASK_ID, "return_value", 2),
        xcoms.get_sequence_item(DAG_ID, RUN_ID, MAPPED_TASK_ID, "return_value", -1),
        xcoms.get_sequence_item(DAG_ID, RUN_ID, MAPPED_TASK_ID, "return_value", 3),
        xcoms.get_sequence_slice(DAG_ID, RUN_ID, MAPPED_TASK_ID, "return_value", 1, None, None),
        xcoms.get_sequence_slice(DAG_ID, RUN_ID, MAPPED_TASK_ID, "return_value", None, None, 2),
    ]


def scenario_variables(world: World) -> list[Any]:
    start(world)
    variables = world.client.variables
    observed = [variables.get("contract_var"), variables.keys(prefix="contract_")]
    variables.set("contract_var", "one")
    variables.set("contract_other", "two")
    variables.set("unrelated", "three")
    observed += [
        variables.get("contract_var"),
        variables.keys(prefix="contract_"),
        variables.keys(prefix="contract_", limit=1, offset=1),
    ]
    variables.set("contract_var", "updated")
    observed.append(variables.get("contract_var"))
    variables.delete("contract_var")
    observed.append(variables.get("contract_var"))
    observed.append(variables.delete("contract_var"))
    return observed


def scenario_connections(world: World) -> list[Any]:
    start(world)
    return [
        world.client.connections.get(CONNECTION.conn_id),
        world.client.connections.get("contract_missing_conn"),
    ]


def scenario_task_state(world: World) -> list[Any]:
    start(world)
    state = world.client.task_state_store
    observed = [state.get(world.ti_id, "offset")]
    state.set(world.ti_id, "offset", {"row": 10}, None)
    # The store records the expiry and removes the key in a cleanup of its own, so it is still read.
    state.set(world.ti_id, "other", "value", NOW - timedelta(days=1))
    observed += [state.get(world.ti_id, "offset"), state.get(world.ti_id, "other")]
    state.set(world.ti_id, "offset", {"row": 20}, None)
    observed.append(state.get(world.ti_id, "offset"))
    state.delete(world.ti_id, "offset")
    observed.append(state.get(world.ti_id, "offset"))
    state.clear(world.ti_id)
    observed.append(state.get(world.ti_id, "other"))
    return observed


def scenario_heartbeat(world: World) -> list[Any]:
    start(world)
    world.client.task_instances.heartbeat(world.ti_id, pid=os.getpid())
    return ["heartbeat answered"]


def scenario_task_instance_data(world: World) -> list[Any]:
    start(world)
    instances = world.client.task_instances
    observed = [
        instances.set_rtif(world.ti_id, {"templated": "rendered"}),
        instances.set_rendered_map_index(world.ti_id, "label"),
        instances.get_previous_successful_dagrun(world.ti_id),
        instances.validate_inlets_and_outlets(world.ti_id),
    ]
    instances.skip_downstream_tasks(world.ti_id, SkipDownstreamTasks(tasks=[DOWNSTREAM_TASK_ID]))
    return observed


def scenario_success(world: World) -> list[Any]:
    start(world)
    world.client.task_instances.succeed(world.ti_id, NOW, [], [], None)
    return [world.final_state()]


def scenario_failure(world: World) -> list[Any]:
    start(world)
    world.client.task_instances.finish(world.ti_id, TerminalStateNonSuccess.FAILED, NOW, None)
    return [world.final_state()]


def scenario_skip(world: World) -> list[Any]:
    start(world)
    world.client.task_instances.finish(world.ti_id, TerminalStateNonSuccess.SKIPPED, NOW, None)
    return [world.final_state()]


def scenario_retry(world: World) -> list[Any]:
    start(world)
    world.client.task_instances.retry(world.ti_id, NOW, None, retry_delay_seconds=30, retry_reason="again")
    return [world.final_state()]


def scenario_defer(world: World) -> list[Any]:
    start(world)
    world.client.task_instances.defer(
        world.ti_id,
        DeferTask(
            classpath="airflow.triggers.testing.SuccessTrigger",
            trigger_kwargs={},
            trigger_timeout=timedelta(minutes=5),
            next_method="resume",
            next_kwargs={"a": 1},
        ),
    )
    return [world.final_state()]


def scenario_reschedule(world: World) -> list[Any]:
    start(world)
    world.client.task_instances.reschedule(
        world.ti_id, RescheduleTask(reschedule_date=NOW + timedelta(minutes=5), end_date=NOW)
    )
    return [world.final_state()]


SCENARIOS: dict[str, Scenario] = {
    name.removeprefix("scenario_"): function
    for name, function in globals().items()
    if name.startswith("scenario_")
}


def build_in_memory_world() -> tuple[World, InMemoryExecutionAPI]:
    ti_id = UUID(int=1)
    run = DagRunPayload(
        dag_id=DAG_ID,
        run_id=RUN_ID,
        logical_date=NOW,
        data_interval_start=NOW,
        data_interval_end=NOW,
        run_after=NOW,
        start_date=NOW,
        end_date=None,
        run_type=DagRunType.MANUAL,
        state=DagRunState.RUNNING,
        conf={"contract": True},
        consumed_asset_events=[],
        partition_key=None,
    )
    api = InMemoryExecutionAPI(TIRunContext(dag_run=run, max_tries=1, should_retry=True), ti_id=ti_id)
    api.connections[CONNECTION.conn_id] = CONNECTION
    world = World(
        client=api.build_client(),
        ti_id=ti_id,
        final_state=lambda: api.outcome.state if api.outcome else None,
    )
    return world, api


@pytest.fixture
def real_world(dag_maker, session, task_sdk_client):
    clear_db_connections(add_default_connections_back=False)
    clear_db_variables()
    with dag_maker(dag_id=DAG_ID, serialized=True, session=session):
        task = EmptyOperator(task_id=TASK_ID, retries=1)
        task >> EmptyOperator(task_id=DOWNSTREAM_TASK_ID)
        PythonOperator.partial(task_id=MAPPED_TASK_ID, python_callable=str).expand(op_args=[[1], [2], [3]])
    dag_run = dag_maker.create_dagrun(
        run_id=RUN_ID,
        run_type=DagRunType.MANUAL,
        logical_date=NOW,
        data_interval=(NOW, NOW),
        conf={"contract": True},
        state=DagRunState.RUNNING,
    )
    ti = dag_run.get_task_instance(TASK_ID, session=session)
    ti.set_state(TaskInstanceState.QUEUED, session=session)
    session.add(
        Connection(
            conn_id=CONNECTION.conn_id,
            conn_type=CONNECTION.conn_type,
            host=CONNECTION.host,
            schema=CONNECTION.schema_,
            login=CONNECTION.login,
            password=CONNECTION.password,
            port=CONNECTION.port,
            extra=CONNECTION.extra,
        )
    )
    session.commit()
    ti_id, dag_run_id = ti.id, dag_run.id

    def final_state() -> str | None:
        # A retry archives the attempt that ended and gives the task instance a new one, in up_for_retry.
        session.expire_all()
        return str(session.get(DagRun, dag_run_id).get_task_instance(TASK_ID, session=session).state)

    yield World(client=task_sdk_client, ti_id=ti_id, final_state=final_state)
    clear_db_connections(add_default_connections_back=False)
    clear_db_variables()


def normalize(observed: list[Any]) -> list[Any]:
    """Make what the client returned comparable: its models as dictionaries."""
    return [item.model_dump(mode="json") if hasattr(item, "model_dump") else item for item in observed]


@pytest.mark.parametrize("scenario", SCENARIOS)
def test_in_memory_api_answers_as_the_real_api_does(scenario, real_world):
    in_memory_world, _ = build_in_memory_world()

    in_memory = normalize(SCENARIOS[scenario](in_memory_world))
    real = normalize(SCENARIOS[scenario](real_world))

    assert in_memory == real


def test_every_route_of_the_real_api_is_listed():
    real = {
        f"{method} {context.path}"
        for context in iter_api_routes(execution_api_router.routes)
        if isinstance(context.original_route, APIRoute)
        for method in context.original_route.methods
    }

    listed = {route.name for route in ROUTES}

    assert listed == real


def test_every_answered_route_has_a_scenario():
    answered: set[str] = set()
    for scenario in SCENARIOS.values():
        world, api = build_in_memory_world()
        scenario(world)
        answered |= api.answered_routes

    assert {route.name for route in ROUTES if route.handler} == answered


def test_the_in_memory_api_speaks_the_version_of_the_real_api():
    assert str(bundle.versions[0].value) == API_VERSION


def test_a_refused_route_is_refused_by_name():
    world, api = build_in_memory_world()
    start(world)

    with pytest.raises(ServerResponseError) as error:
        world.client.dag_runs.trigger("other_dag", "other_run", None, None)

    assert error.value.response.status_code == 501
    assert [refused.operation for refused in api.refused] == ["trigger a Dag run"]
