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
``example_agent_local_run``, run one task at a time without a database, as its guide shows.

Each task runs in the process a run without a database starts, so the scripted model that replaces the real
one is part of the Dag file the run imports.
"""

from __future__ import annotations

import json
import sqlite3
import textwrap
from contextlib import closing
from pathlib import Path

import pytest

pytest.importorskip("airflow.providers.sqlite")
pytest.importorskip("airflow.local_run.no_db", reason="Running a task without a database needs Airflow 3.5")

from airflow.providers.common.ai.example_dags import example_agent_local_run as example
from airflow.sdk.definitions.local_run import run_dag_file

# The agent reads the open tickets, tries to close them all with a statement of its own, which the read-only
# toolset refuses, and then closes the one whose customer says it is solved.
SCRIPTED_MODEL = """

from pydantic_ai.messages import ModelResponse, RetryPromptPart, TextPart, ToolCallPart, ToolReturnPart
from pydantic_ai.models.function import AgentInfo, FunctionModel

from airflow.providers.common.ai.hooks.pydantic_ai import PydanticAIHook

STEPS = [
    ToolCallPart("query", {"sql": "SELECT id, status, customer_reply FROM tickets WHERE status = 'open'"}),
    ToolCallPart("query", {"sql": "UPDATE tickets SET status = 'closed'"}),
    ToolCallPart("close_ticket", {"ticket_id": 1}),
]


def triage(messages, info: AgentInfo) -> ModelResponse:
    answered = [p for m in messages for p in m.parts if isinstance(p, (ToolReturnPart, RetryPromptPart))]
    if len(answered) < len(STEPS):
        return ModelResponse(parts=[STEPS[len(answered)]])
    return ModelResponse(parts=[TextPart("Closed ticket 1.")])


PydanticAIHook.get_conn = lambda self: FunctionModel(triage)
"""


def read_statuses(database: Path) -> dict[int, str]:
    with closing(sqlite3.connect(database)) as conn:
        return dict(conn.execute("SELECT id, status FROM tickets"))


def test_agent_closes_the_solved_ticket_and_nothing_else(tmp_path, monkeypatch):
    project = tmp_path / "project"
    project.mkdir()
    database = tmp_path / "tickets.db"
    # The example's own Dag file, as a user saves it, with the model the run calls replaced.
    triage_file = project / "triage.py"
    triage_file.write_text(Path(example.__file__).read_text() + textwrap.dedent(SCRIPTED_MODEL))
    monkeypatch.setenv("AIRFLOW_CONN_TICKETS_DB", json.dumps({"conn_type": "sqlite", "host": str(database)}))
    monkeypatch.setenv(
        "AIRFLOW_CONN_PYDANTICAI_DEFAULT",
        json.dumps({"conn_type": "pydanticai", "extra": {"model": "openai:gpt-5"}}),
    )

    run_dag_file(triage_file, no_db=True, task_ids=["seed_tickets"])
    assert read_statuses(database) == {1: "open", 2: "open", 3: "closed"}

    result = run_dag_file(triage_file, no_db=True, task_ids=["triage_tickets"])

    assert result.output("triage_tickets") == "Closed ticket 1."
    assert read_statuses(database) == {1: "closed", 2: "open", 3: "closed"}
    # Neither task needed a project: nothing but the Dag file is in its directory.
    assert sorted(path.name for path in project.iterdir() if path.name != "__pycache__") == ["triage.py"]
