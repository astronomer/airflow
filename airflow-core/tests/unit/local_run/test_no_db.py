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
One task from a Dag file, run without a metadata database: each test starts the real processes.

The runner gets its own environment without any Airflow setting of the test suite's, so these tests never
touch the test database.
"""

from __future__ import annotations

import getpass
import json
import os
import re
import shutil
import signal
import stat
import subprocess
import sys
import textwrap
import time
from datetime import UTC, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from unittest import mock
from uuid import uuid4

import psutil
import pytest

from airflow.local_run import no_db
from airflow.local_run.runner import ConfigSetupError, UsageSetupError
from airflow.sdk import DAG, task, task_group, timezone
from airflow.sdk.definitions.local_run import run_dag_file
from airflow.sdk.exceptions import DagExecutionError, LocalRunConfigError, LocalRunUsageError
from airflow.sdk.testing._execution_api import InMemoryExecutionAPI
from airflow.serialization.definitions.mappedoperator import SerializedMappedOperator
from airflow.serialization.serialized_objects import DagSerialization

from tests_common.test_utils.paths import AIRFLOW_ROOT_PATH

SLEEP = [sys.executable, "-c", "import time; time.sleep(120)"]
SCENARIOS = """
import json
import os
import subprocess
import sys
import time
from datetime import timedelta
from pathlib import Path

import structlog

from airflow.providers.standard.operators.trigger_dagrun import TriggerDagRunOperator
from airflow.providers.standard.triggers.temporal import TimeDeltaTrigger
from airflow.sdk import DAG, BaseOperator, Connection, Variable, task
from airflow.sdk.bases.sensor import BaseSensorOperator

MARKERS = Path(os.environ["NO_DB_MARKERS"])
SLEEP = [sys.executable, "-c", "import time; time.sleep(120)"]


def mark(name, text="ran"):
    with (MARKERS / name).open("a") as file:
        file.write(text + "\\n")


class Defers(BaseOperator):
    def execute(self, context):
        mark("defers")
        self.defer(trigger=TimeDeltaTrigger(timedelta(seconds=1)), method_name="resume")

    def resume(self, context, event=None):
        mark("resumed")


class NeverReady(BaseSensorOperator):
    def poke(self, context):
        mark("reschedules")
        return False


with DAG("scenarios", schedule=None) as dag:

    @task
    def double():
        mark("double")
        return [2, 4]

    @task
    def total(values):
        mark("total")
        return sum(values)

    @task(multiple_outputs=True)
    def pair():
        mark("pair")
        return {"left": 1, "right": 2}

    @task
    def use_left(left):
        return left + 100

    @task
    def read_custom(value):
        return value

    @task
    def square(number):
        return number * number

    @task
    def add_up(values):
        mark("add_up")
        return sum(values)

    @task(multiple_outputs=True)
    def split(number):
        return {"low": number, "high": number + 10}

    @task
    def add_up_highs(values):
        return sum(values)

    @task
    def read_user(**context):
        return context["dag_run"].triggering_user_name

    @task
    def label(item, **context):
        return f"{context['ti'].map_index}:{item}"

    @task(map_index_template="n{{ ti.map_index }}")
    def named(number, **context):
        return [context["ti"].map_index, context["ti"].rendered_map_index]

    @task
    def read_dates(**context):
        run = context["dag_run"]
        return {
            "logical_date": run.logical_date.isoformat(),
            "start": context["data_interval_start"].isoformat(),
            "end": context["data_interval_end"].isoformat(),
            "run_id": run.run_id,
        }

    @task(retries=3)
    def read_max_tries(**context):
        return context["ti"].max_tries

    @task
    def log_anonymously():
        structlog.get_logger().warning("MARK-anonymous", extra=1)

    @task
    def exit_abnormally():
        os._exit(3)

    @task
    def pull_default(**context):
        return context["ti"].xcom_pull(task_ids="double")

    @task
    def pull_indexed(**context):
        return context["ti"].xcom_pull(task_ids="double", map_indexes=0)

    @task(retries=3)
    def fail():
        mark("fail")
        raise ValueError("boom")

    @task
    def stateful(**context):
        store = context["task_state_store"]
        count = int(store.get("count") or 0) + 1
        store.set("count", str(count))
        return count

    @task
    def counter(item, **context):
        store = context["task_state_store"]
        count = int(store.get("count") or 0) + 1
        store.set("count", str(count))
        return count

    @task
    def read_secrets():
        return {
            "variable": Variable.get("scenario_variable"),
            "host": Connection.get("scenario_connection").host,
        }

    @task
    def read_environment():
        names = (
            "AIRFLOW__DATABASE__SQL_ALCHEMY_CONN",
            "AIRFLOW__SECRETS__BACKEND",
            "AIRFLOW__SECRETS__BACKEND_KWARGS",
            "AIRFLOW__CORE__EXECUTION_API_SERVER_URL",
            "AIRFLOW_CONFIG",
        )
        return {
            "settings": {name: os.environ.get(name) for name in names},
            "from_the_deployment": sorted(
                name for name, value in os.environ.items() if "from-the-deployment" in value or "nosuch" in value
            ),
        }

    @task
    def leave_children():
        # One stays in the task's process group, one of those with nothing of the task's environment to
        # recognize it by; the other starts a process group of its own.
        group = subprocess.Popen(SLEEP)
        scrubbed = subprocess.Popen(SLEEP, env={})
        detached = subprocess.Popen(SLEEP, start_new_session=True)
        (MARKERS / "children.json").write_text(json.dumps([group.pid, scrubbed.pid, detached.pid]))

    @task
    def leave_children_and_fail():
        group = subprocess.Popen(SLEEP)
        scrubbed = subprocess.Popen(SLEEP, env={})
        detached = subprocess.Popen(SLEEP, start_new_session=True)
        (MARKERS / "children.json").write_text(json.dumps([group.pid, scrubbed.pid, detached.pid]))
        raise ValueError("boom")

    @task
    def leave_scrubbed_and_detached():
        # What an operator that runs a command in a session of its own with an environment of its own does to
        # one the command leaves in the background: nothing of the task's group or environment is left to
        # recognize it by. The attempt notes its processes down as it runs, so the task outlives a few polls.
        child = subprocess.Popen(SLEEP, env={}, start_new_session=True)
        (MARKERS / "children.json").write_text(json.dumps([child.pid]))
        time.sleep(2)

    @task
    def leave_daemon():
        # Only forks, and leaves its session: it has nothing of an environment but the one it was forked with.
        if os.fork() == 0:
            os.setsid()
            (MARKERS / "children.json").write_text(json.dumps([os.getpid()]))
            time.sleep(120)
            os._exit(0)
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            try:
                json.loads((MARKERS / "children.json").read_text())
                break
            except (OSError, ValueError):
                time.sleep(0.05)

    @task
    def leave_shell_background():
        # What a BashOperator with env= does to a command its script leaves in the background: the shell ends at
        # once, and the command has nothing of the task's environment, group or session.
        started = subprocess.run(
            ["bash", "-c", "env -i setsid sleep 120 >/dev/null 2>&1 & echo $!"],
            check=True,
            capture_output=True,
            text=True,
        )
        (MARKERS / "children.json").write_text(json.dumps([int(started.stdout)]))

    @task
    def read_conf(**context):
        return context["dag_run"].conf

    @task
    def sleeper():
        child = subprocess.Popen(SLEEP)
        (MARKERS / "sleeper.json").write_text(json.dumps([os.getpid(), child.pid]))
        time.sleep(120)

    doubled = double()
    total(doubled)
    read_custom(doubled["custom"])
    add_up(square.expand(number=[1, 2, 3]))
    add_up_highs(split.expand(number=[1, 2])["high"])
    read_user()
    label.expand(item=doubled)
    named.expand(number=[10, 20, 30])
    counter.expand(item=[1, 2, 3])
    read_dates()
    read_max_tries()
    exit_abnormally()
    log_anonymously()
    doubled >> pull_default()
    doubled >> pull_indexed()
    use_left(pair()["left"])
    fail()
    stateful()
    read_secrets()
    read_environment()
    leave_children()
    leave_children_and_fail()
    leave_scrubbed_and_detached()
    leave_daemon()
    leave_shell_background()
    read_conf()
    sleeper()
    Defers(task_id="defers")
    NeverReady(task_id="reschedules", mode="reschedule", poke_interval=60, timeout=600)
    TriggerDagRunOperator(task_id="trigger_other", trigger_dag_id="other")


if __name__ == "__main__":
    dag.run()
"""


@pytest.fixture
def markers(tmp_path, monkeypatch) -> Path:
    """Where the tasks leave a trace of having run; outside the project, which a run must leave alone."""
    directory = tmp_path / "markers"
    directory.mkdir()
    monkeypatch.setenv("NO_DB_MARKERS", str(directory))
    return directory


@pytest.fixture
def project(tmp_path, markers) -> Path:
    """A directory with nothing in it but a Dag file."""
    directory = tmp_path / "project"
    directory.mkdir()
    (directory / "scenarios.py").write_text(SCENARIOS)
    return directory


def run_task(project: Path, task_id: str | tuple[str, int], **options):
    return run_dag_file(project / "scenarios.py", no_db=True, task_ids=[task_id], **options)


def list_ran(markers: Path) -> list[str]:
    return sorted(path.name for path in markers.iterdir())


def assert_left_no_database(project: Path) -> None:
    """The project holds no Airflow home, database or log; importing the Dag file may cache its bytecode."""
    assert sorted(path.name for path in project.iterdir() if path.name != "__pycache__") == ["scenarios.py"]


def is_running(pid: int) -> bool:
    try:
        return psutil.Process(pid).status() != psutil.STATUS_ZOMBIE
    except psutil.NoSuchProcess:
        return False


def wait_until_stopped(pids: list[int]) -> list[int]:
    """Return the ones of ``pids`` that are still running after a deadline far past what stopping them takes."""
    deadline = time.monotonic() + 30
    while time.monotonic() < deadline and any(is_running(pid) for pid in pids):
        time.sleep(0.1)
    return [pid for pid in pids if is_running(pid)]


class TestOneAttempt:
    def test_runs_the_task_on_the_input_it_is_given_and_no_other_task(self, project, markers):
        result = run_task(project, "total", inputs={"double": [2, 4]})

        assert result.state == "success"
        assert result.task_states == {("total", -1): "success"}
        assert result.output("total") == 6
        assert list_ran(markers) == ["total"]
        assert_left_no_database(project)

    def test_runs_a_task_that_has_no_upstream_task(self, project, markers):
        result = run_task(project, "double")

        assert result.output("double") == [2, 4]
        assert list_ran(markers) == ["double"]

    def test_gives_a_task_the_input_it_pulls_with_xcom_pull(self, project, capfd):
        result = run_task(project, "pull_default", inputs={"double": [2, 4]})

        assert result.output("pull_default") == [2, 4]
        assert "no --input gave" not in capfd.readouterr().err

    def test_says_what_a_task_that_pulls_an_index_of_an_unmapped_output_finds(self, project, capfd):
        result = run_task(project, "pull_indexed", inputs={"double": [2, 4]})

        assert result.output("pull_indexed") is None
        assert (
            "! pull_indexed read its output of 'double' at map index 0, which a task that is not mapped "
            "does not have"
        ) in capfd.readouterr().err

    def test_gives_a_task_the_output_of_each_map_index_of_a_mapped_task(self, project, capfd):
        result = run_task(project, "add_up", inputs={"square": [1, 4, 9]})

        assert result.output("add_up") == 14
        assert "no --input gave" not in capfd.readouterr().err

    def test_gives_a_task_a_key_of_each_map_index_of_a_mapped_task_with_multiple_outputs(self, project):
        result = run_task(
            project, "add_up_highs", inputs={"split": [{"low": 1, "high": 11}, {"low": 2, "high": 12}]}
        )

        assert result.output("add_up_highs") == 23

    def test_the_triggering_user_is_the_one_who_runs_it(self, project):
        try:
            user = getpass.getuser()
        except (KeyError, OSError):
            pytest.skip("The system names no user for this process")

        assert run_task(project, "read_user").output("read_user") == user

    def test_shows_the_line_a_task_logs_without_a_logger_name_once(self, project, capfd):
        run_task(project, "log_anonymously")

        assert capfd.readouterr().err.count("MARK-anonymous") == 1

    @pytest.mark.parametrize(
        ("task_id", "inputs", "output"),
        [
            pytest.param("pull_default", {"double": None}, None, id="none-for-a-task"),
            pytest.param("add_up", {"square": [1, None, 3]}, 4, id="none-for-a-map-index"),
            pytest.param("add_up", {"square": []}, 0, id="no-map-index"),
        ],
    )
    def test_an_input_that_holds_no_output_leaves_no_xcom_and_no_note(
        self, project, capfd, task_id, inputs, output
    ):
        assert run_task(project, task_id, inputs=inputs).output(task_id) == output
        assert "no --input gave" not in capfd.readouterr().err

    def test_says_how_the_process_of_a_task_that_ends_without_reporting_died(self, project, capfd):
        with pytest.raises(DagExecutionError):
            run_task(project, "exit_abnormally")

        assert "Process exited abnormally exit_code=3" in capfd.readouterr().err

    def test_gives_a_task_one_key_of_an_upstream_task_that_has_multiple_outputs(self, project):
        result = run_task(project, "use_left", inputs={"pair": {"left": 1, "right": 2}})

        assert result.output("use_left") == 101

    @pytest.mark.parametrize(
        ("task_id", "inputs", "message"),
        [
            pytest.param(
                "total",
                None,
                r"^'total' reads the output of 'double', which no input gives: supply it with --input double=JSON$",
                id="missing-input-names-the-producing-task",
            ),
            pytest.param(
                "use_left",
                {"pair": [1, 2]},
                r"^'pair' has multiple_outputs, so its input must be a JSON object$",
                id="multiple-outputs-take-an-object",
            ),
            pytest.param(
                "use_left",
                None,
                r"^'use_left' reads the key 'left' of 'pair', which no input gives: "
                r"supply it with --input pair=JSON, an object that has 'left'$",
                id="a-key-of-multiple-outputs-no-input-gives",
            ),
            pytest.param(
                "use_left",
                {"pair": {"right": 2}},
                r"^'use_left' reads the key 'left' of 'pair', which its input does not have$",
                id="an-input-without-the-key-the-task-reads",
            ),
            pytest.param(
                "read_custom",
                {"double": [2, 4]},
                r"^'read_custom' reads the XCom 'custom' of 'double', which --input cannot give: it supplies the "
                r"return value of a task, or the keys of it when the task has multiple_outputs$",
                id="a-key-no-input-can-give",
            ),
            pytest.param(
                "use_left",
                {"pair": None},
                r"^'use_left' reads the key 'left' of 'pair', which its input does not have$",
                id="no-output-given-for-the-task-with-multiple-outputs-the-key-is-read-from",
            ),
            pytest.param(
                "add_up",
                {"square": 5},
                r"^'square' is mapped, so its input is a JSON list of the outputs of its map indexes$",
                id="a-mapped-task-given-what-is-not-a-list",
            ),
            pytest.param(
                "add_up_highs",
                {"split": [{"high": 11}, 12]},
                r"^'split' has multiple_outputs, so its input must be a JSON list of objects$",
                id="a-mapped-task-with-multiple-outputs-given-what-is-not-objects",
            ),
            pytest.param(
                "total",
                {"double": [2, 4], "pair": {}},
                r"^'pair' is not directly upstream of 'total'; inputs are for double$",
                id="input-of-a-task-that-is-not-upstream",
            ),
            pytest.param(
                "double",
                {"total": 1},
                r"^'total' is not directly upstream of 'double'; inputs are for none: it has no upstream tasks$",
                id="input-for-a-task-without-upstream",
            ),
            pytest.param(
                "total",
                {"double": [2, 4], "nothing": 1},
                r"^Dag 'scenarios' has no task 'nothing' to give an input for$",
                id="input-for-a-task-the-dag-lacks",
            ),
            pytest.param(
                "nothing", None, r"^Dag 'scenarios' has no task 'nothing'\.$", id="task-the-dag-lacks"
            ),
            pytest.param(
                "totl",
                None,
                r"^Dag 'scenarios' has no task 'totl'\. Did you mean 'total'\?$",
                id="task-the-dag-lacks-with-a-close-one",
            ),
        ],
    )
    def test_refuses_what_the_task_cannot_be_given_before_it_runs(
        self, project, markers, task_id, inputs, message
    ):
        with pytest.raises(LocalRunUsageError, match=message):
            run_task(project, task_id, inputs=inputs)

        assert list_ran(markers) == []
        assert_left_no_database(project)

    @pytest.mark.parametrize(
        ("dag_source", "message"),
        [
            pytest.param(
                """
                from airflow.sdk import DAG, task

                with DAG("refused", schedule=None):
                    @task
                    def one(number: int):
                        return number

                    one.expand(number=[1, 2])
                """,
                r"^--no-db cannot run 'one' without a map index: it is mapped, so name the one to run, as in "
                r"--task 'one\[0\]'$",
                id="mapped-without-an-index",
            ),
            pytest.param(
                """
                from airflow.sdk import DAG, task, task_group

                with DAG("refused", schedule=None):
                    @task
                    def one(number):
                        return number

                    @task_group(prefix_group_id=False)
                    def group(number):
                        return one(number)

                    group.expand(number=[1, 2])
                """,
                r"^--no-db cannot run 'one': it is in a mapped task group, which no input can give a map index "
                r"to run$",
                id="mapped-task-group",
            ),
            pytest.param(
                """
                from airflow.sdk import DAG, task

                with DAG("refused", schedule=None):
                    @task(run_as_user="someone")
                    def one():
                        return 1

                    one()
                """,
                r"^--no-db cannot run 'one': its run_as_user needs a worker$",
                id="run-as-another-user",
            ),
            pytest.param(
                """
                from airflow.sdk import DAG, Asset, task

                with DAG("refused", schedule=None):
                    @task(outlets=[Asset("somewhere")])
                    def one():
                        return 1

                    one()
                """,
                r"^--no-db cannot run 'one': it declares asset inlets or outlets, whose events a database records$",
                id="asset-outlets",
            ),
            pytest.param(
                """
                from airflow.sdk import DAG, Asset, task

                with DAG("refused", schedule=None):
                    @task(inlets=[Asset("somewhere")])
                    def one():
                        return 1

                    one()
                """,
                r"^--no-db cannot run 'one': it declares asset inlets or outlets, whose events a database records$",
                id="asset-inlets",
            ),
        ],
    )
    def test_names_the_reason_a_task_cannot_run_without_a_database(self, tmp_path, dag_source, message):
        source = tmp_path / "refused.py"
        source.write_text(textwrap.dedent(dag_source))

        with pytest.raises(LocalRunUsageError, match=message):
            run_dag_file(source, no_db=True, task_ids=["one"])

    def test_the_task_sees_the_conf_it_was_given(self, project):
        assert run_task(project, "read_conf", run_conf={"n": 1}).output("read_conf") == {"n": 1}

    def test_a_failed_attempt_is_not_retried(self, project, markers):
        with pytest.raises(DagExecutionError, match=r"failed tasks: fail$") as raised:
            run_task(project, "fail")

        assert raised.value.result.task_states == {("fail", -1): "failed"}
        # The task asks for three retries; a database-free run has one attempt.
        assert (markers / "fail").read_text() == "ran\n"

    @pytest.mark.parametrize(
        ("task_id", "state", "detail"),
        [
            pytest.param(
                "defers",
                "deferred",
                r"defers deferred to airflow\.providers\.standard\.triggers\.temporal\.DateTimeTrigger: ",
                id="deferral",
            ),
            pytest.param(
                "reschedules",
                "up_for_reschedule",
                r"reschedules asked to be rescheduled for \d{4}-\d\d-\d\dT\S+: ",
                id="reschedule",
            ),
        ],
    )
    def test_a_deferral_or_a_reschedule_ends_the_attempt_and_returns_its_result(
        self, project, markers, capfd, task_id, state, detail
    ):
        result = run_task(project, task_id)

        assert result.state == state
        assert result.task_states == {(task_id, -1): state}
        assert not result.succeeded
        err = capfd.readouterr().err
        assert f"Ended unfinished ({state})" in err
        assert re.search(detail, err)
        # Nothing waits for the trigger or runs the task again.
        assert list_ran(markers) == [task_id]
        assert (markers / task_id).read_text() == "ran\n"

    def test_an_operation_it_cannot_do_is_named(self, project, capfd):
        with pytest.raises(DagExecutionError, match=r"failed tasks: trigger_other"):
            run_task(project, "trigger_other")

        assert (
            "! trigger_other: trigger a Dag run is not supported without a database "
            "(POST /dag-runs/{dag_id}/{run_id})"
        ) in capfd.readouterr().err

    @pytest.mark.parametrize(
        ("pull", "note"),
        [
            pytest.param(
                'xcom_pull(task_ids="middle")',
                "! second read its output of 'middle', which no --input gave; supply it with --input middle=JSON",
                id="the-return-value",
            ),
            pytest.param(
                'xcom_pull(task_ids="middle", key="custom")',
                "! second read its XCom 'custom' of 'middle', which --input cannot give: it supplies the return "
                "value of a task, or the keys of it when the task has multiple_outputs",
                id="another-key",
            ),
            pytest.param(
                'xcom_pull(task_ids="first")',
                "! second read its output of 'first', which is not directly upstream of it, so --input cannot "
                "give it; inputs are for middle",
                id="a-task-that-is-not-directly-upstream",
            ),
        ],
    )
    def test_a_task_that_reads_what_nothing_gave_is_told_what_can_be_passed(
        self, tmp_path, capfd, pull, note
    ):
        source = tmp_path / "reads.py"
        source.write_text(
            textwrap.dedent(
                """
                from airflow.sdk import DAG, task

                with DAG("reads", schedule=None):
                    @task
                    def first():
                        return 1

                    @task
                    def middle():
                        return 2

                    @task
                    def second(**context):
                        return context["ti"].PULL

                    first() >> middle() >> second()
                """
            ).replace("PULL", pull)
        )

        run_dag_file(source, no_db=True, task_ids=["second"])

        assert note in capfd.readouterr().err


class TestMappedInstance:
    def test_runs_one_map_index_of_a_task_that_expands_over_a_list_of_the_dag_file(self, project):
        result = run_dag_file(project / "scenarios.py", no_db=True, task_ids=[("square", 1)])

        assert result.state == "success"
        assert result.task_states == {("square", 1): "success"}
        assert result.ran == {("square", 1)}
        assert result.output("square", 1) == 4
        assert_left_no_database(project)

    def test_runs_one_map_index_of_a_task_that_expands_over_what_an_input_gives(self, project, markers):
        result = run_dag_file(
            project / "scenarios.py", no_db=True, task_ids=[("label", 1)], inputs={"double": [2, 4]}
        )

        assert result.output("label", 1) == "1:4"
        # The task that makes what it expands over does not run.
        assert list_ran(markers) == []

    def test_the_task_sees_its_map_index_and_the_one_rendered_from_its_template(self, project):
        result = run_dag_file(project / "scenarios.py", no_db=True, task_ids=[("named", 2)])

        assert result.output("named", 2) == [2, "n2"]

    @pytest.mark.parametrize(
        ("task", "inputs", "message"),
        [
            pytest.param(
                ("square", 3),
                None,
                r"^--no-db cannot run 'square\[3\]': 'square' expands over 3 items, so its map indexes are 0 to 2$",
                id="after-the-last-index-of-a-list",
            ),
            pytest.param(
                ("label", 2),
                {"double": [2, 4]},
                r"^--no-db cannot run 'label\[2\]': 'label' expands over 2 items, so its map indexes are 0 to 1$",
                id="after-the-last-index-of-an-input",
            ),
            pytest.param(
                ("label", 0),
                {"double": []},
                r"^--no-db cannot run 'label\[0\]': 'label' expands over nothing, so it has no map index$",
                id="an-input-with-nothing-in-it",
            ),
            pytest.param(
                ("label", 0),
                None,
                r"^'label' reads the output of 'double', which no input gives: supply it with --input double=JSON$",
                id="no-input-for-what-it-expands-over",
            ),
            pytest.param(
                ("total", 0),
                {"double": [2, 4]},
                r"^--no-db cannot run 'total\[0\]': 'total' is not mapped, so it has no map index$",
                id="an-index-for-a-task-that-is-not-mapped",
            ),
            pytest.param(
                "square",
                None,
                r"^--no-db cannot run 'square' without a map index: it is mapped, so name the one to run, as in "
                r"--task 'square\[0\]'$",
                id="a-mapped-task-without-an-index",
            ),
        ],
    )
    def test_refuses_a_map_index_it_cannot_run_before_the_task_does(
        self, project, markers, task, inputs, message
    ):
        with pytest.raises(LocalRunUsageError, match=message):
            run_dag_file(project / "scenarios.py", no_db=True, task_ids=[task], inputs=inputs)

        assert list_ran(markers) == []


MAPPED_SOURCES = """
from airflow.sdk import DAG, task

with DAG("sources", schedule=None):

    @task
    def numbers():
        return [1, 2, 3]

    @task
    def letters():
        return ["a", "b"]

    @task
    def echo(item):
        return item

    @task
    def combine(left, right):
        return [left, right]

    @task
    def configured(item, config):
        return [item, config]

    first, second = numbers(), letters()
    echo.override(task_id="over_map").expand(item=first.map(lambda number: number * 10))
    echo.override(task_id="over_zip").expand(item=first.zip(second))
    echo.override(task_id="over_padded_zip").expand(item=first.zip(second, fillvalue="-"))
    echo.override(task_id="over_concat").expand(item=first.concat(second))
    combine.override(task_id="over_a_product").expand(left=first, right=second)
    echo.override(task_id="over_dicts").expand_kwargs([{"item": 1}, {"item": 2}])
    echo.override(task_id="over_one_dict").expand_kwargs([{"item": 1}])
    configured.partial(config=first).expand(item=[1, 2])
"""


class TestMappedSources:
    @staticmethod
    def run_index(tmp_path: Path, task_id: str, index: int, inputs: dict):
        source = tmp_path / "sources.py"
        source.write_text(MAPPED_SOURCES)
        return run_dag_file(source, no_db=True, task_ids=[(task_id, index)], inputs=inputs)

    @pytest.mark.parametrize(
        ("task_id", "inputs", "last_index", "last_output", "items"),
        [
            pytest.param("over_map", {"numbers": [1, 2, 3]}, 2, 30, 3, id="mapped-on-the-way"),
            pytest.param(
                "over_zip", {"numbers": [1, 2, 3], "letters": ["a", "b"]}, 1, (2, "b"), 2, id="zipped"
            ),
            pytest.param(
                "over_padded_zip",
                {"numbers": [1, 2, 3], "letters": ["a", "b"]},
                2,
                (3, "-"),
                3,
                id="zipped-with-a-fill-value",
            ),
            pytest.param(
                "over_concat", {"numbers": [1, 2, 3], "letters": ["a", "b"]}, 4, "b", 5, id="concatenated"
            ),
            pytest.param("over_map", {"numbers": (1, 2, 3, 4)}, 3, 40, 4, id="a-tuple-from-a-script"),
            pytest.param(
                "over_a_product",
                {"numbers": [1, 2, 3], "letters": ["a", "b"]},
                5,
                [3, "b"],
                6,
                id="a-product",
            ),
            pytest.param("over_dicts", {}, 1, 2, 2, id="a-list-of-dicts"),
            pytest.param("over_one_dict", {}, 0, 1, 1, id="a-list-of-one-dict"),
        ],
    )
    def test_the_last_map_index_runs_and_the_one_after_it_is_refused(
        self, tmp_path, task_id, inputs, last_index, last_output, items
    ):
        result = self.run_index(tmp_path, task_id, last_index, inputs)

        assert result.output(task_id, last_index) == last_output
        with pytest.raises(
            LocalRunUsageError,
            match=rf"^--no-db cannot run '{task_id}\[{items}\]': '{task_id}' expands over {items} "
            rf"item{'' if items == 1 else 's'}, so its map indexes are 0 to {items - 1}$",
        ):
            self.run_index(tmp_path, task_id, items, inputs)

    def test_what_the_task_reads_besides_what_it_expands_over_is_asked_for(self, tmp_path):
        with pytest.raises(
            LocalRunUsageError,
            match=r"^'configured' reads the output of 'numbers', which no input gives: supply it with "
            r"--input numbers=JSON$",
        ):
            self.run_index(tmp_path, "configured", 0, {})

    @pytest.mark.parametrize(
        ("value", "found"),
        [
            pytest.param(5, "5", id="a-number"),
            pytest.param(None, "null", id="null"),
            pytest.param("abc", "'abc'", id="a-string"),
            pytest.param({1, 2}, "a builtins.set", id="a-set"),
        ],
    )
    def test_an_input_that_is_not_a_list_or_an_object_is_refused(self, tmp_path, value, found):
        with pytest.raises(
            LocalRunUsageError,
            match=rf"^--no-db cannot expand over the input for 'numbers': it is {found}, and a mapped task "
            r"expands over a list or an object$",
        ):
            self.run_index(tmp_path, "over_map", 0, {"numbers": value})

    def test_an_index_of_a_source_that_cannot_be_counted_is_refused(self):
        task = SimpleNamespace(task_id="odd", _get_specified_expand_input=lambda: object())

        with pytest.raises(
            UsageSetupError,
            match=r"^--no-db cannot run 'odd\[2\]': the Dag file and the inputs do not tell how many items "
            r"'odd' expands over, so there is no telling that 2 is one of its map indexes$",
        ):
            no_db.check_map_index(task, 2, {})

    def test_a_native_dags_mapped_task_is_left_to_its_runtime_to_count(self):
        task = mock.create_autospec(SerializedMappedOperator, instance=True)
        task.task_id = "native"

        no_db.check_map_index(task, 2, {})


LOOP_AND_READERS = """
from airflow.sdk import DAG, task, task_group

with DAG("scopes", schedule=None):
    evaluated = []

    @task_group
    def refine():
        @task
        def improve(*, loop):
            return 1.0

        @task
        def evaluate(estimate):
            return {"error": 0.0}

        evaluated.append(evaluate(improve()))

    def done(*, loop):
        return True

    refine.loop(max_iterations=3, until=done)

    @task
    def report(history):
        return len(list(history))

    @task
    def after():
        return "after"

    report(evaluated[0])
    evaluated[0] >> after()
"""
MAPPED_GROUP_AND_READERS = """
from airflow.sdk import DAG, task, task_group

with DAG("scopes", schedule=None):

    @task_group
    def group(number):
        @task
        def inner(number):
            return number * 2

        return inner(number)

    @task
    def report(values):
        return values

    @task
    def after():
        return "after"

    mapped = group.expand(number=[1, 2, 3])
    report(mapped)
    mapped >> after()
"""


class TestScopesWithNoOutputToGive:
    """A task of a loop or of a mapped task group has no output an input can stand in for."""

    @pytest.fixture
    def write_dag(self, tmp_path):
        def write(source: str) -> Path:
            path = tmp_path / "scopes.py"
            path.write_text(textwrap.dedent(source))
            return path

        return write

    @pytest.mark.parametrize(
        ("source", "task_id", "inputs", "message"),
        [
            pytest.param(
                LOOP_AND_READERS,
                "refine.improve",
                None,
                r"^--no-db cannot run 'refine.improve': it is in a loop$",
                id="a-task-of-a-loop",
            ),
            pytest.param(
                LOOP_AND_READERS,
                "report",
                None,
                r"^--no-db cannot run 'report': it reads the output of 'refine.evaluate', a task of the loop "
                r"'refine', which no input can give$",
                id="a-reader-of-a-loop",
            ),
            pytest.param(
                LOOP_AND_READERS,
                "report",
                {"refine.evaluate": [1]},
                r"^--no-db cannot run 'report': it reads the output of 'refine.evaluate', a task of the loop "
                r"'refine', which no input can give$",
                id="a-reader-of-a-loop-with-an-input-for-it",
            ),
            pytest.param(
                MAPPED_GROUP_AND_READERS,
                "report",
                None,
                r"^--no-db cannot run 'report': it reads the output of 'group.inner', a task of the mapped "
                r"task group 'group', which no input can give$",
                id="a-reader-of-a-mapped-task-group",
            ),
            pytest.param(
                MAPPED_GROUP_AND_READERS,
                "report",
                {"group.inner": [2, 4, 6]},
                r"^--no-db cannot run 'report': it reads the output of 'group.inner', a task of the mapped "
                r"task group 'group', which no input can give$",
                id="a-reader-of-a-mapped-task-group-with-an-input-for-it",
            ),
        ],
    )
    def test_is_refused_by_name_before_the_attempt(self, write_dag, source, task_id, inputs, message):
        with pytest.raises(LocalRunUsageError, match=message):
            run_dag_file(write_dag(source), no_db=True, task_ids=[task_id], inputs=inputs)

    @pytest.mark.parametrize("source", [LOOP_AND_READERS, MAPPED_GROUP_AND_READERS], ids=["loop", "group"])
    def test_a_task_that_only_comes_after_the_scope_runs(self, write_dag, source):
        result = run_dag_file(write_dag(source), no_db=True, task_ids=["after"])

        assert result.output("after") == "after"

    def test_an_input_for_a_task_of_the_scope_that_nothing_reads_is_refused(self, write_dag):
        with pytest.raises(
            LocalRunUsageError,
            match=r"^'group.inner' is in the mapped task group 'group', where no input can stand in for its "
            r"output$",
        ):
            run_dag_file(
                write_dag(MAPPED_GROUP_AND_READERS),
                no_db=True,
                task_ids=["after"],
                inputs={"group.inner": [2, 4, 6]},
            )

    @staticmethod
    def build_dag_with_loop() -> DAG:
        with DAG("scopes", schedule=None) as dag:
            evaluated = []

            @task_group
            def refine():
                @task
                def improve(*, loop):
                    return 1.0

                @task
                def evaluate(estimate):
                    return {"error": 0.0}

                evaluated.append(evaluate(improve()))

            def done(*, loop):
                return True

            refine.loop(max_iterations=3, until=done)

            @task.stub(queue="typescript")
            def report(history): ...

            report(evaluated[0])
        return dag

    @staticmethod
    def build_dag_with_mapped_group() -> DAG:
        with DAG("scopes", schedule=None) as dag:

            @task_group
            def group(number):
                @task
                def inner(number):
                    return number * 2

                return inner(number)

            @task.stub(queue="typescript")
            def report(values): ...

            report(group.expand(number=[1, 2, 3]))
        return dag

    @pytest.mark.parametrize(
        ("build", "member", "scope"),
        [
            pytest.param("build_dag_with_loop", "refine.evaluate", "the loop 'refine'", id="loop"),
            pytest.param(
                "build_dag_with_mapped_group", "group.inner", "the mapped task group 'group'", id="group"
            ),
        ],
    )
    def test_a_serialized_dag_is_refused_as_the_dag_file_is(self, build, member, scope):
        """A runtime of another language hands over a serialized Dag, whose task groups are not the SDK's."""
        dag = DagSerialization.from_dict(DagSerialization.to_dict(getattr(self, build)()))

        assert no_db.find_ungivable_scope(dag.task_dict[member]) == scope
        with pytest.raises(UsageSetupError, match=rf"it reads the output of '{member}', a task of {scope}, "):
            no_db.refuse_unsupported_reads(dag, dag.task_dict["report"])

    def test_a_pull_of_a_task_of_the_scope_is_told_that_no_input_gives_it(self, tmp_path, capfd):
        source = tmp_path / "pulls.py"
        source.write_text(
            textwrap.dedent(
                """
                from airflow.sdk import DAG, task, task_group

                with DAG("pulls", schedule=None):

                    @task_group
                    def group(number):
                        @task
                        def inner(number):
                            return number

                        return inner(number)

                    @task
                    def second(ti=None):
                        return ti.xcom_pull(task_ids="group.inner")

                    group.expand(number=[1, 2]) >> second()
                """
            )
        )

        run_dag_file(source, no_db=True, task_ids=["second"])

        assert (
            "! second read its XCom 'return_value' of 'group.inner', a task of the mapped task group 'group', "
            "which no input can give"
        ) in capfd.readouterr().err


SCHEDULED = """
from airflow.sdk import DAG, CronDataIntervalTimetable, task

with DAG("scheduled", schedule=CronDataIntervalTimetable("@daily", timezone="UTC")):

    @task
    def read_dates(**context):
        return {
            "logical_date": context["dag_run"].logical_date.isoformat(),
            "start": context["data_interval_start"].isoformat(),
            "end": context["data_interval_end"].isoformat(),
        }

    read_dates()
"""


class TestRunDates:
    def test_the_run_starts_when_the_attempt_does_with_the_interval_its_timetable_gives(self, project):
        result = run_task(project, "read_dates")

        dates = result.output("read_dates")
        assert dates["start"] == dates["end"] == dates["logical_date"]
        assert dates["run_id"].startswith("local__")

    def test_the_attempt_is_the_only_try_whatever_the_retries_of_the_task_say(self, project):
        # The task is declared with retries=3: a retry would need a scheduler to start it.
        assert run_task(project, "read_max_tries").output("read_max_tries") == 0

    def test_the_logical_date_and_the_data_interval_can_be_given(self, project):
        interval = ("2026-01-30T00:00:00+00:00", "2026-01-31T00:00:00+00:00")

        result = run_task(
            project, "read_dates", logical_date="2026-02-01T00:00:00+00:00", data_interval=interval
        )

        assert result.output("read_dates") == {
            "logical_date": "2026-02-01T00:00:00+00:00",
            "start": interval[0],
            "end": interval[1],
            "run_id": mock.ANY,
        }

    def test_a_logical_date_alone_moves_the_interval_the_timetable_gives(self, tmp_path):
        source = tmp_path / "scheduled.py"
        source.write_text(SCHEDULED)

        result = run_dag_file(
            source, no_db=True, task_ids=["read_dates"], logical_date="2026-01-31T12:00:00+00:00"
        )

        assert result.output("read_dates") == {
            "logical_date": "2026-01-31T12:00:00+00:00",
            "start": "2026-01-30T00:00:00+00:00",
            "end": "2026-01-31T00:00:00+00:00",
        }

    def test_a_timetable_that_gives_no_interval_is_refused_naming_the_options_that_do(self, monkeypatch):
        class OnlyTheSchedulerKnows:
            def infer_manual_data_interval(self, *, run_after):
                raise NotImplementedError("only the scheduler can tell")

        monkeypatch.setattr(no_db, "coerce_to_core_timetable", lambda timetable: OnlyTheSchedulerKnows())
        dag = SimpleNamespace(dag_id="events", timetable=object())
        task = SimpleNamespace(is_stub=False)
        now = timezone.utcnow()

        with pytest.raises(
            UsageSetupError,
            match=r"^The timetable of Dag 'events' gives no data interval for a manual run "
            r"\(NotImplementedError: only the scheduler can tell\); give one with --data-interval START/END, "
            r"and the logical date with --logical-date$",
        ):
            no_db.build_run_context(dag, task, "local__1", now, None)

        # With an interval given, the timetable is not asked.
        context = no_db.build_run_context(
            dag,
            task,
            "local__1",
            now,
            None,
            data_interval=("2026-01-30T00:00:00+00:00", "2026-01-31T00:00:00+00:00"),
        )
        assert context.dag_run.data_interval_end == datetime(2026, 1, 31, tzinfo=UTC)


class TestTaskState:
    @staticmethod
    def attempt(project: Path, state_file: Path, *, keep: bool) -> int:
        return run_task(project, "stateful", state_file=state_file, keep_task_state=keep).output("stateful")

    def test_starts_fresh_unless_the_state_file_is_kept(self, project, tmp_path):
        state_file = tmp_path / "state.json"

        assert self.attempt(project, state_file, keep=False) == 1
        assert self.attempt(project, state_file, keep=False) == 1
        assert self.attempt(project, state_file, keep=True) == 2
        assert self.attempt(project, state_file, keep=True) == 3
        assert self.attempt(project, state_file, keep=False) == 1

    def test_without_a_state_file_nothing_is_kept(self, project):
        assert run_task(project, "stateful").output("stateful") == 1
        assert run_task(project, "stateful").output("stateful") == 1

    def test_saves_the_state_for_its_owner_alone(self, project, tmp_path):
        state_file = tmp_path / "state.json"

        self.attempt(project, state_file, keep=False)

        assert stat.S_IMODE(state_file.stat().st_mode) == 0o600
        saved = json.loads(state_file.read_text())
        assert (saved["dag_id"], saved["task_id"], saved["state"]) == (
            "scenarios",
            "stateful",
            {"count": "1"},
        )
        assert datetime.fromisoformat(saved["expires_at"]["count"]) > timezone.utcnow() + timedelta(days=1)
        assert [path.name for path in tmp_path.glob(".state.json*")] == []

    def test_task_state_that_expired_while_the_file_was_kept_is_dropped(self, project, tmp_path, capfd):
        state_file = tmp_path / "state.json"
        state_file.write_text(
            json.dumps(
                {
                    "version": 1,
                    "dag_id": "scenarios",
                    "task_id": "stateful",
                    "state": {"count": "5", "stale": "x"},
                    "expires_at": {
                        "count": datetime(9999, 12, 31, tzinfo=UTC).isoformat(),
                        "stale": datetime(2000, 1, 1, tzinfo=UTC).isoformat(),
                    },
                }
            )
        )

        assert self.attempt(project, state_file, keep=True) == 6

        assert json.loads(state_file.read_text())["state"] == {"count": "6"}
        assert f"{state_file}: dropped the task state that had expired: stale" in capfd.readouterr().err

    def test_a_missing_file_starts_fresh_and_is_created(self, project, tmp_path, capfd):
        state_file = tmp_path / "later.json"

        assert self.attempt(project, state_file, keep=True) == 1

        assert state_file.exists()
        assert (
            f"{state_file} does not exist yet, so the task starts with no task state"
            in capfd.readouterr().err
        )

    def test_each_map_index_of_a_mapped_task_keeps_a_state_of_its_own(self, project, tmp_path):
        state_file = tmp_path / "state.json"

        def attempt(index: int, *, keep: bool) -> int:
            result = run_task(project, ("counter", index), state_file=state_file, keep_task_state=keep)
            return result.output("counter", index)

        assert attempt(0, keep=False) == 1
        assert attempt(0, keep=True) == 2
        with pytest.raises(
            LocalRunUsageError,
            match=r"holds the task state of task 'counter\[0\]' of Dag 'scenarios', not of task 'counter\[1\]'",
        ):
            attempt(1, keep=True)
        assert attempt(1, keep=False) == 1
        assert json.loads(state_file.read_text())["map_index"] == 1

    def test_a_file_of_another_task_is_refused(self, project, tmp_path, markers):
        state_file = tmp_path / "state.json"
        state_file.write_text(
            json.dumps(
                {"version": 1, "dag_id": "scenarios", "task_id": "other", "state": {}, "expires_at": {}}
            )
        )

        with pytest.raises(
            LocalRunUsageError, match=r"holds the task state of task 'other' of Dag 'scenarios'"
        ):
            run_task(project, "stateful", state_file=state_file, keep_task_state=True)

        assert list_ran(markers) == []

    def test_a_state_file_that_cannot_be_saved_stops_the_attempt_before_the_task_runs(
        self, project, markers, tmp_path
    ):
        with pytest.raises(LocalRunConfigError, match=r"The task state cannot be saved to .*missing"):
            run_task(project, "double", state_file=tmp_path / "missing" / "state.json")

        assert list_ran(markers) == []

    def test_a_state_file_that_is_a_directory_stops_the_attempt_before_the_task_runs(
        self, project, markers, tmp_path
    ):
        with pytest.raises(
            LocalRunConfigError, match=r"The task state cannot be saved to .*: it is a directory"
        ):
            run_task(project, "double", state_file=tmp_path)

        assert list_ran(markers) == []


def build_api() -> InMemoryExecutionAPI:
    return InMemoryExecutionAPI(run_context=mock.sentinel.run_context, ti_id=uuid4())


class TestReadTaskState:
    @pytest.mark.parametrize(
        ("content", "message"),
        [
            pytest.param("not json", r"The state file .* cannot be read", id="not-json"),
            pytest.param("[]", r"is not a state file that --no-db saved", id="not-an-object"),
            pytest.param(
                json.dumps({"version": 2, "dag_id": "d", "task_id": "wanted", "state": {}, "expires_at": {}}),
                r"is not a state file that --no-db saved",
                id="another-version",
            ),
            pytest.param(
                json.dumps(
                    {"version": 1, "dag_id": "d", "task_id": "wanted", "state": {}, "expires_at": {"k": "x"}}
                ),
                r"is not a state file that --no-db saved",
                id="expiry-that-is-no-date",
            ),
            pytest.param(
                json.dumps({"version": 1, "dag_id": "d", "task_id": "t", "state": {}, "expires_at": {}}),
                r"holds the task state of task 't' of Dag 'd', not of task 'wanted' of Dag 'd'",
                id="another-task",
            ),
        ],
    )
    def test_refuses_a_file_it_did_not_save(self, tmp_path, content, message):
        path = tmp_path / "state.json"
        path.write_text(content)

        with pytest.raises(UsageSetupError, match=message):
            no_db.read_task_state(path, "d", "wanted", -1, build_api())

    def test_refuses_a_file_saved_for_another_map_index(self, tmp_path):
        path = tmp_path / "state.json"
        no_db.write_task_state(path, "d", "wanted", 1, build_api())

        with pytest.raises(
            UsageSetupError,
            match=r"holds the task state of task 'wanted\[1\]' of Dag 'd', not of task 'wanted\[0\]' of Dag 'd'",
        ):
            no_db.read_task_state(path, "d", "wanted", 0, build_api())
        no_db.read_task_state(path, "d", "wanted", 1, build_api())

    def test_a_state_file_that_cannot_be_saved_names_where(self, tmp_path):
        with pytest.raises(ConfigSetupError, match=r"The task state cannot be saved to .*missing"):
            no_db.write_task_state(tmp_path / "missing" / "state.json", "d", "t", -1, build_api())


class TestLeavesNoProcessBehind:
    def test_kills_what_it_waited_for_when_interrupted_while_it_waits(self):
        child = subprocess.Popen(SLEEP)
        attempt = no_db.SupervisedAttempt()
        try:
            with (
                mock.patch.object(
                    attempt, "find_attempt_processes", autospec=True, return_value=[psutil.Process(child.pid)]
                ),
                mock.patch.object(no_db, "stop_processes", autospec=True, side_effect=KeyboardInterrupt),
                pytest.raises(KeyboardInterrupt),
            ):
                attempt._wait_for_try(lambda: [], lambda: None)

            assert child.wait(timeout=10) == -signal.SIGKILL
        finally:
            if child.poll() is None:
                child.kill()
                child.wait()

    @pytest.mark.parametrize(
        "task_id",
        [
            "leave_children",
            "leave_children_and_fail",
            "leave_scrubbed_and_detached",
            "leave_daemon",
            pytest.param(
                "leave_shell_background",
                marks=pytest.mark.skipif(
                    sys.platform != "linux",
                    reason="Only Linux lets the run adopt a process whose parent ended",
                ),
            ),
        ],
    )
    def test_stops_what_the_task_started_when_it_ends(self, project, markers, task_id):
        if task_id == "leave_children_and_fail":
            with pytest.raises(DagExecutionError):
                run_task(project, task_id)
        else:
            run_task(project, task_id)

        children = json.loads((markers / "children.json").read_text())
        assert wait_until_stopped(children) == []

    @mock.patch.object(no_db, "report", autospec=True)
    @mock.patch.object(no_db.ctypes, "get_errno", autospec=True, return_value=1)
    @mock.patch.object(no_db.ctypes, "CDLL", autospec=True)
    @mock.patch.object(no_db, "CAN_ADOPT_ORPHANS", True)
    def test_says_when_it_cannot_adopt_what_the_task_leaves_running(
        self, mock_cdll, mock_get_errno, mock_report
    ):
        mock_cdll.return_value = mock.Mock(spec=["prctl"], **{"prctl.return_value": -1})

        no_db.adopt_orphaned_processes()

        mock_cdll.return_value.prctl.assert_called_once_with(no_db.PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0)
        mock_report.assert_called_once_with(
            "Cannot adopt what the task leaves running (errno 1): a process it forks and detaches may keep "
            "running after the attempt"
        )

    @pytest.mark.parametrize(
        ("interrupt", "exit_code"),
        [
            pytest.param(signal.SIGINT, 130, id="sigint"),
            pytest.param(signal.SIGTERM, 130, id="sigterm"),
            pytest.param(signal.SIGHUP, 130, id="sighup"),
            pytest.param(signal.SIGKILL, -signal.SIGKILL, id="launcher-killed"),
        ],
    )
    def test_stops_the_task_and_what_it_started_when_interrupted(
        self, project, markers, interrupt, exit_code
    ):
        launcher = subprocess.Popen(
            [
                sys.executable,
                "-c",
                textwrap.dedent(
                    """
                    import signal
                    import sys
                    from airflow.sdk.definitions.local_run import run_dag_file

                    # A background job of a non-interactive shell starts with SIGINT ignored, and Python then
                    # does not turn it into KeyboardInterrupt; under nohup SIGHUP is ignored too.
                    signal.signal(signal.SIGINT, signal.default_int_handler)
                    signal.signal(signal.SIGTERM, signal.SIG_DFL)
                    signal.signal(signal.SIGHUP, signal.SIG_DFL)
                    try:
                        run_dag_file(sys.argv[1], no_db=True, task_ids=["sleeper"])
                    except KeyboardInterrupt:
                        sys.exit(130)
                    """
                ),
                str(project / "scenarios.py"),
            ]
        )
        started = markers / "sleeper.json"
        try:
            deadline = time.monotonic() + 120
            while not started.exists() or not started.read_text():
                assert launcher.poll() is None, "the process exited before the task started"
                assert time.monotonic() < deadline, "task did not start"
                time.sleep(0.2)
            task_pid, child_pid = json.loads(started.read_text())

            launcher.send_signal(interrupt)

            assert launcher.wait(timeout=60) == exit_code
            assert wait_until_stopped([task_pid, child_pid]) == []
        finally:
            if launcher.poll() is None:
                launcher.kill()
                launcher.wait()
            if started.exists() and started.read_text():
                for pid in json.loads(started.read_text()):
                    if is_running(pid):
                        psutil.Process(pid).kill()


def run_entry_point(project: Path, *arguments: str, **environment: str) -> subprocess.CompletedProcess:
    return subprocess.run(
        [*arguments],
        cwd=project,
        env={**os.environ, **environment},
        capture_output=True,
        text=True,
        timeout=240,
        check=False,
    )


# What a deployment's shell holds. None of it can be used: the driver does not exist, nothing listens on the
# port and the backend is not importable, so a process that read it would fail.
DEPLOYMENT = {
    "AIRFLOW__DATABASE__SQL_ALCHEMY_CONN": "postgresql+nosuchdriver://nobody:nope@127.0.0.1:1/airflow",
    "AIRFLOW__CORE__EXECUTION_API_SERVER_URL": "http://127.0.0.1:1/execution/",
    "AIRFLOW__SECRETS__BACKEND": "nosuchmodule.NoSuchBackend",
    "AIRFLOW__SECRETS__BACKEND_KWARGS": '{"token": "from-the-deployment"}',
    # A setting that neither the project's options nor the run's own take the place of.
    "AIRFLOW__API__INSTANCE_NAME": "from-the-deployment",
}
AIRFLOW_CLI = [sys.executable, "-m", "airflow", "run", "scenarios.py"]
SCRIPT = [sys.executable, "scenarios.py"]


class TestEntryPoints:
    def test_airflow_run_prints_the_output_of_the_task(self, project, markers):
        done = run_entry_point(
            project, *AIRFLOW_CLI, "--no-db", "--task", "total", "--input", "double=[2, 4]", **DEPLOYMENT
        )

        assert done.returncode == 0, done.stderr
        assert done.stdout.splitlines() == ["Outputs:", "  total = 6"]
        assert list_ran(markers) == ["total"]
        assert_left_no_database(project)

    def test_a_dag_file_run_as_a_script_runs_the_task_the_same_way(self, project, markers):
        done = run_entry_point(
            project, *SCRIPT, "--no-db", "--task", "total", "--input", "double=[2, 4]", **DEPLOYMENT
        )

        assert done.returncode == 0, done.stderr
        assert "Succeeded in " in done.stderr
        assert list_ran(markers) == ["total"]
        assert_left_no_database(project)

    @pytest.mark.parametrize("entry_point", [AIRFLOW_CLI, SCRIPT], ids=["airflow-run", "script"])
    def test_a_task_is_required(self, project, markers, entry_point):
        # A script is a run without a database only when it is given --task too, so it takes no deployment here.
        done = run_entry_point(
            project, *entry_point, "--no-db", **({} if entry_point is SCRIPT else DEPLOYMENT)
        )

        # The command exits with the usage error code; a script raises the error, so Python exits with 1.
        assert done.returncode == (1 if entry_point is SCRIPT else 2)
        assert "--no-db runs one task for one attempt: give --task once" in done.stderr
        assert list_ran(markers) == []
        assert_left_no_database(project)

    @pytest.mark.parametrize("entry_point", [AIRFLOW_CLI, SCRIPT], ids=["airflow-run", "script"])
    def test_ends_with_a_failure_when_the_attempt_fails(self, project, markers, entry_point):
        done = run_entry_point(project, *entry_point, "--no-db", "--task", "fail", **DEPLOYMENT)

        assert done.returncode == 1
        assert list_ran(markers) == ["fail"]
        assert_left_no_database(project)

    @pytest.mark.parametrize("entry_point", [AIRFLOW_CLI, SCRIPT], ids=["airflow-run", "script"])
    def test_a_missing_input_is_a_usage_error(self, project, markers, entry_point):
        done = run_entry_point(project, *entry_point, "--no-db", "--task", "total", **DEPLOYMENT)

        assert done.returncode == (1 if entry_point is SCRIPT else 2)
        assert "'total' reads the output of 'double', which no input gives" in done.stderr
        assert "--input double=JSON" in done.stderr
        assert list_ran(markers) == []

    @pytest.mark.parametrize(
        ("task_id", "state", "line"),
        [
            pytest.param(
                "defers",
                "deferred",
                "defers deferred to airflow.providers.standard.triggers.temporal.DateTimeTrigger",
                id="deferral",
            ),
            pytest.param(
                "reschedules",
                "up_for_reschedule",
                "reschedules asked to be rescheduled for ",
                id="reschedule",
            ),
        ],
    )
    def test_airflow_run_exits_with_5_when_the_task_deferred_or_asked_to_be_rescheduled(
        self, project, markers, task_id, state, line
    ):
        done = run_entry_point(project, *AIRFLOW_CLI, "--no-db", "--task", task_id, **DEPLOYMENT)

        assert done.returncode == 5, done.stderr
        assert line in done.stderr
        assert f"Ended unfinished ({state})" in done.stderr
        assert done.stdout == ""
        assert list_ran(markers) == [task_id]
        assert_left_no_database(project)

    def test_a_script_gets_the_result_of_a_task_that_deferred_and_decides_for_itself(self, project):
        done = run_entry_point(project, *SCRIPT, "--no-db", "--task", "defers", **DEPLOYMENT)

        assert done.returncode == 0, done.stderr
        assert "Ended unfinished (deferred)" in done.stderr

    def test_airflow_run_runs_one_map_index_of_a_mapped_task(self, project, markers):
        done = run_entry_point(project, *AIRFLOW_CLI, "--no-db", "--task", "square[1]", **DEPLOYMENT)

        assert done.returncode == 0, done.stderr
        assert done.stdout.splitlines() == ["Outputs:", "  square[1] = 4"]
        assert_left_no_database(project)

    def test_the_dates_of_the_run_are_refused_without_the_option_for_it(self, project, markers):
        done = run_entry_point(project, *AIRFLOW_CLI, "--task", "read_dates", "--logical-date", "2026-01-31")

        assert done.returncode == 2
        assert "--logical-date and --data-interval set the dates of the one run" in done.stderr
        assert list_ran(markers) == []

    def test_the_deployment_in_the_shell_is_read_without_the_option(self, project):
        # What makes the runs above prove that the shell's settings stay out: they would break the command.
        done = run_entry_point(project, *AIRFLOW_CLI, "--task", "total", **DEPLOYMENT)

        assert done.returncode != 0
        assert "nosuchmodule" in done.stderr


class TestDeploymentSettings:
    def test_the_task_does_not_see_the_deployment_in_the_shell(self, project, tmp_path, monkeypatch):
        for name, value in DEPLOYMENT.items():
            monkeypatch.setenv(name, value)
        monkeypatch.setenv("AIRFLOW_CONFIG", str(tmp_path / "deployment.cfg"))

        seen = run_task(project, "read_environment").output("read_environment")

        assert seen["from_the_deployment"] == []
        # What the task process is given in place of any database.
        assert seen["settings"].pop("AIRFLOW__DATABASE__SQL_ALCHEMY_CONN") == "airflow-db-not-allowed:///"
        assert seen["settings"] == {
            "AIRFLOW__SECRETS__BACKEND": None,
            "AIRFLOW__SECRETS__BACKEND_KWARGS": None,
            "AIRFLOW__CORE__EXECUTION_API_SERVER_URL": None,
            "AIRFLOW_CONFIG": None,
        }

    def test_a_project_backend_and_the_environment_stay_usable(self, project, tmp_path, monkeypatch):
        (project / "pyproject.toml").write_text(
            textwrap.dedent(
                f"""
                [tool.airflow.secrets]
                backend = "airflow.secrets.local_filesystem.LocalFilesystemBackend"
                backend_kwargs = {{ variables_file_path = {json.dumps(str(tmp_path / "backend.json"))} }}
                """
            )
        )
        (tmp_path / "backend.json").write_text(json.dumps({"scenario_variable": "from the backend"}))
        monkeypatch.setenv("AIRFLOW_CONN_SCENARIO_CONNECTION", "http://from-the-environment")
        for name, value in DEPLOYMENT.items():
            monkeypatch.setenv(name, value)

        result = run_task(project, "read_secrets")

        assert result.output("read_secrets") == {
            "variable": "from the backend",
            "host": "from-the-environment",
        }

    def test_connections_and_variables_are_looked_up_in_the_order_of_a_worker(
        self, project, tmp_path, monkeypatch
    ):
        """The project's backend, then the environment, then the files given to the run; there is no database."""
        (project / "pyproject.toml").write_text(
            textwrap.dedent(
                f"""
                [tool.airflow.secrets]
                backend = "airflow.secrets.local_filesystem.LocalFilesystemBackend"
                backend_kwargs = {{ variables_file_path = {json.dumps(str(tmp_path / "backend.json"))} }}
                """
            )
        )
        (tmp_path / "backend.json").write_text(json.dumps({"scenario_variable": "backend"}))
        variables = tmp_path / "variables.json"
        variables.write_text(json.dumps({"scenario_variable": "file"}))
        connections = tmp_path / "connections.json"
        connections.write_text(json.dumps({"scenario_connection": "http://file"}))

        from_file = run_task(project, "read_secrets", variables_file=variables, connections_file=connections)
        monkeypatch.setenv("AIRFLOW_VAR_SCENARIO_VARIABLE", "environment")
        monkeypatch.setenv("AIRFLOW_CONN_SCENARIO_CONNECTION", "http://environment")
        from_environment = run_task(
            project, "read_secrets", variables_file=variables, connections_file=connections
        )

        # The backend has the variable only: it beats the file and the environment, which beat each other for
        # the connection the backend lacks.
        assert from_file.output("read_secrets") == {"variable": "backend", "host": "file"}
        assert from_environment.output("read_secrets") == {"variable": "backend", "host": "environment"}

    def test_a_project_that_names_a_backend_that_cannot_be_used_stops_the_attempt(self, project, markers):
        (project / "pyproject.toml").write_text(
            '[tool.airflow.secrets]\nbackend = "missing_provider.secrets.Backend"\n'
        )

        with pytest.raises(
            LocalRunConfigError, match=r"The secrets backend missing_provider\.secrets\.Backend"
        ):
            run_task(project, "total", inputs={"double": [2, 4]})

        assert list_ran(markers) == []


TS_EXAMPLE = AIRFLOW_ROOT_PATH / "ts-sdk" / "example"
TS_SETTINGS = """
[tool.airflow.sdk]
coordinators = { ts = { classpath = "airflow.sdk.coordinators.node.NodeCoordinator" } }
queue_to_coordinator = { typescript = "ts" }
"""


class TestBuildStubContext:
    @pytest.fixture
    def dag(self) -> DAG:
        with DAG("stubs", schedule=None) as dag:

            @task
            def producer():
                return "hello"

            @task.stub(queue="typescript", execution_timeout=timedelta(seconds=30))
            def greet(message: str): ...

            @task
            def plain():
                return 1

            greet(producer())
            plain()
        return dag

    @pytest.mark.parametrize("serialized", [False, True], ids=["as-written", "as-parsed"])
    def test_a_stub_task_gets_its_arguments_and_timeout_as_the_execution_api_sends_them(
        self, dag, serialized
    ):
        if serialized:
            dag = DagSerialization.from_dict(DagSerialization.to_dict(dag))

        assert no_db.build_stub_context(dag.task_dict["greet"]) == {
            "arg_bindings": [
                {"name": "message", "kind": "xcom", "task_id": "producer", "value_schema": {"type": "string"}}
            ],
            "execution_timeout": 30.0,
        }

    def test_a_task_that_is_not_a_stub_gets_nothing(self, dag):
        assert no_db.build_stub_context(dag.task_dict["plain"]) == {}


def test_a_runtime_that_parses_a_dag_file_gets_the_database_settings_the_run_started_with(monkeypatch):
    monkeypatch.setenv("AIRFLOW__DATABASE__SQL_ALCHEMY_CONN", "airflow-db-not-allowed:///")
    monkeypatch.setenv("AIRFLOW__CORE__SQL_ALCHEMY_CONN", "airflow-db-not-allowed:///")

    with no_db.restore_database_settings({"AIRFLOW__DATABASE__SQL_ALCHEMY_CONN": "sqlite:///run.db"}):
        assert os.environ["AIRFLOW__DATABASE__SQL_ALCHEMY_CONN"] == "sqlite:///run.db"
        assert "AIRFLOW__CORE__SQL_ALCHEMY_CONN" not in os.environ

    assert os.environ["AIRFLOW__DATABASE__SQL_ALCHEMY_CONN"] == "airflow-db-not-allowed:///"
    assert os.environ["AIRFLOW__CORE__SQL_ALCHEMY_CONN"] == "airflow-db-not-allowed:///"


class TestTypeScriptTask:
    @pytest.fixture
    def typescript_project(self, tmp_path) -> Path:
        """A project with the TypeScript SDK's example Dag and its bundle, which run on Node 22 or later."""
        bundle = TS_EXAMPLE / "dist" / "bundle.min.mjs"
        if not bundle.is_file():
            pytest.skip(f"{bundle} is not built; ts-sdk/example/README.md says how to build it")
        node = shutil.which("node")
        version = subprocess.check_output([node, "--version"], text=True).strip() if node else "none"
        if not node or int(version.removeprefix("v").split(".")[0]) < 22:
            pytest.skip(f"The TypeScript SDK needs Node 22 or later on PATH, not {version}")
        directory = tmp_path / "typescript"
        directory.mkdir()
        (directory / "pyproject.toml").write_text(TS_SETTINGS)
        shutil.copy(TS_EXAMPLE / "dags" / "typescript_example.py", directory)
        (directory / "dist").mkdir()
        shutil.copy(bundle, directory / "dist")
        return directory

    def test_runs_a_task_of_a_dag_file_that_its_runtime_parses(self, typescript_project):
        result = run_dag_file(
            typescript_project / "dist" / "bundle.min.mjs",
            no_db=True,
            dag_id="typescript_native_example",
            task_ids=["publish_daily"],
        )

        assert result.output("publish_daily") == {"cadence": "daily"}
        assert not (typescript_project / ".airflow").exists()

    @pytest.mark.parametrize(
        ("task_id", "inputs", "message"),
        [
            pytest.param(
                "refine.improve",
                None,
                r"^--no-db cannot run 'refine.improve': it is in a loop$",
                id="a-task-of-a-loop",
            ),
            pytest.param(
                "report",
                None,
                r"^--no-db cannot run 'report': it reads the output of 'refine.evaluate', a task of the loop "
                r"'refine', which no input can give$",
                id="a-reader-of-a-loop",
            ),
            pytest.param(
                "report",
                {"refine.accurateEnough": True},
                r"^--no-db cannot run 'report': it reads the output of 'refine.evaluate', a task of the loop "
                r"'refine', which no input can give$",
                id="a-reader-of-a-loop-with-an-input-for-its-gate",
            ),
            pytest.param(
                "finished",
                {"refine.accurateEnough": True},
                r"^'refine.accurateEnough' is in the loop 'refine', where no input can stand in for its output$",
                id="an-input-for-the-gate-of-a-loop",
            ),
        ],
    )
    def test_refuses_a_task_of_a_loop_and_what_reads_its_output_by_name(
        self, typescript_project, task_id, inputs, message
    ):
        with pytest.raises(LocalRunUsageError, match=message):
            run_dag_file(
                typescript_project / "dist" / "bundle.min.mjs",
                no_db=True,
                dag_id="typescript_loop_example",
                task_ids=[task_id],
                inputs=inputs,
            )

        assert not (typescript_project / ".airflow").exists()

    def test_runs_a_task_that_only_comes_after_a_loop(self, typescript_project):
        result = run_dag_file(
            typescript_project / "dist" / "bundle.min.mjs",
            no_db=True,
            dag_id="typescript_loop_example",
            task_ids=["finished"],
        )

        assert result.task_states == {("finished", -1): "success"}

    def test_runs_through_its_coordinator_on_an_input_it_is_given(self, typescript_project):
        result = run_dag_file(
            typescript_project / "typescript_example.py",
            no_db=True,
            task_ids=["build_message"],
            inputs={"python_start": "hello from Python"},
        )

        assert result.output("build_message") == {
            "message": "hello from TypeScript; upstream=hello from Python",
            "upstream": "hello from Python",
        }
        assert not (typescript_project / ".airflow").exists()
