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

import json
import subprocess
import sys
import textwrap

import pytest

from airflow import _no_db_environment as hook
from airflow.sdk.definitions._internal import local_run_settings


@pytest.mark.parametrize(
    ("argv", "orig_argv", "expected"),
    [
        pytest.param(
            ["/usr/bin/airflow", "run", "pipeline.py", "--no-db", "--task", "t"],
            ["/usr/bin/python", "/usr/bin/airflow", "run", "pipeline.py", "--no-db", "--task", "t"],
            True,
            id="airflow-run",
        ),
        pytest.param(
            ["airflow.exe", "run", "pipeline.py", "--no-db", "--task", "t"],
            ["airflow.exe", "run", "pipeline.py", "--no-db", "--task", "t"],
            True,
            id="windows-console-script",
        ),
        pytest.param(
            ["/usr/bin/airflow", "run", "pipeline.py", "--no-d", "--task", "t"],
            ["/usr/bin/python", "/usr/bin/airflow", "run", "pipeline.py", "--no-d", "--task", "t"],
            True,
            id="abbreviated-option",
        ),
        pytest.param(
            ["/usr/bin/airflow", "run", "pipeline.py", "--task", "t"],
            ["/usr/bin/python", "/usr/bin/airflow", "run", "pipeline.py", "--task", "t"],
            False,
            id="airflow-run-with-a-database",
        ),
        pytest.param(
            ["/usr/bin/airflow", "dags", "list", "--no-db"],
            ["/usr/bin/python", "/usr/bin/airflow", "dags", "list", "--no-db"],
            False,
            id="another-airflow-command",
        ),
        pytest.param(
            ["/usr/bin/airflow", "run", "pipeline.py", "--task", "t", "--", "--no-db"],
            ["/usr/bin/python", "/usr/bin/airflow", "run", "pipeline.py", "--task", "t", "--", "--no-db"],
            False,
            id="option-after-the-separator",
        ),
        pytest.param(
            ["-m", "run", "pipeline.py", "--no-db", "--task", "t"],
            ["/usr/bin/python", "-m", "airflow", "run", "pipeline.py", "--no-db", "--task", "t"],
            True,
            id="python-m-airflow",
        ),
        pytest.param(
            ["-m", "run", "pipeline.py", "--no-db", "--task", "t"],
            ["/usr/bin/python", "-X", "dev", "-m", "airflow.__main__", "run", "--no-db", "--task", "t"],
            True,
            id="python-m-airflow-main-with-an-interpreter-option",
        ),
        pytest.param(
            ["-m", "run", "pipeline.py", "--no-db", "--task", "t"],
            ["/usr/bin/python", "-mairflow", "run", "pipeline.py", "--no-db", "--task", "t"],
            True,
            id="python-m-airflow-written-as-one-argument",
        ),
        pytest.param(
            ["-m", "dags", "--no-db"],
            ["/usr/bin/python", "-m", "airflow", "dags", "--no-db"],
            False,
            id="python-m-airflow-another-command",
        ),
        pytest.param(
            ["-m", "--no-db"],
            ["/usr/bin/python", "-m", "pytest", "--no-db"],
            False,
            id="python-m-another-module",
        ),
        pytest.param(
            ["/site-packages/pytest/__main__.py", "--no-db"],
            ["/usr/bin/python", "-m", "pytest", "--no-db"],
            False,
            id="python-m-another-module-as-it-runs",
        ),
        pytest.param(
            ["/work/dag.py", "--no-db", "--task", "t", "-mairflow"],
            ["/usr/bin/python", "/work/dag.py", "--no-db", "--task", "t", "-mairflow"],
            True,
            id="dag-file-as-a-script-with-an-argument-that-looks-like-an-option",
        ),
        pytest.param(
            ["/work/dag.py", "--no-db", "--task", "t"],
            ["/usr/bin/python", "/work/dag.py", "--no-db", "--task", "t"],
            True,
            id="dag-file-as-a-script",
        ),
        pytest.param(
            ["/work/dag.py", "--no-d", "--ta=t"],
            ["/usr/bin/python", "/work/dag.py", "--no-d", "--ta=t"],
            True,
            id="dag-file-as-a-script-with-abbreviated-options",
        ),
        pytest.param(
            ["/work/maintenance.py", "--no-db"],
            ["/usr/bin/python", "/work/maintenance.py", "--no-db"],
            False,
            id="script-of-a-deployment-with-an-option-of-its-own-named-like-it",
        ),
        pytest.param(
            ["/work/maintenance.py", "--no-db", "--tasks", "a,b", "--tag", "x"],
            ["/usr/bin/python", "/work/maintenance.py", "--no-db", "--tasks", "a,b", "--tag", "x"],
            False,
            id="script-of-a-deployment-whose-options-only-start-like-task",
        ),
        pytest.param(
            ["/work/dag.py", "--task", "t"],
            ["/usr/bin/python", "/work/dag.py", "--task", "t"],
            False,
            id="dag-file-as-a-script-with-a-database",
        ),
        pytest.param(
            ["/usr/bin/pytest", "--no-db"],
            ["/usr/bin/python", "/usr/bin/pytest", "--no-db"],
            False,
            id="another-program-with-the-option",
        ),
    ],
)
def test_tells_a_run_without_a_database_from_other_processes(argv, orig_argv, expected):
    assert hook.is_no_db_run(argv, orig_argv) is expected


def test_keeps_no_airflow_setting_but_the_arguments_of_a_secrets_backend():
    environ = {
        "AIRFLOW__DATABASE__SQL_ALCHEMY_CONN": "postgresql://deployment",
        "AIRFLOW__SECRETS__BACKEND": "deployment.Backend",
        "AIRFLOW__SECRETS__BACKEND_KWARG__TOKEN": "kept",
        "AIRFLOW_HOME": "/deployment",
        "AIRFLOW_CONFIG": "/deployment/airflow.cfg",
        "_AIRFLOW__PRIVATE": "dropped",
        "__AIRFLOW_PRIVATE": "dropped",
        "AIRFLOW_CONN_API": "http://kept",
        "AIRFLOW_VAR_TIER": "kept",
        "AWS_ACCESS_KEY_ID": "kept",
        "PATH": "/bin",
    }

    assert hook.get_isolated_environment(environ) == {
        "AIRFLOW__SECRETS__BACKEND_KWARG__TOKEN": "kept",
        "AIRFLOW_CONN_API": "http://kept",
        "AIRFLOW_VAR_TIER": "kept",
        "AWS_ACCESS_KEY_ID": "kept",
        "PATH": "/bin",
    }


def test_drops_what_the_environment_of_the_run_drops():
    # The process that starts a run and the run's process each drop the shell's settings, and must agree.
    assert hook.SETTING_PREFIX == local_run_settings.ENV_PREFIX
    assert set(hook.DROPPED_NAMES) == local_run_settings._DROPPED_ENV_NAMES
    assert hook.DROPPED_PREFIXES == local_run_settings._DROPPED_ENV_PREFIXES
    assert hook.KEPT_PREFIX == local_run_settings._SECRETS_BACKEND_KWARG_PREFIX


PROBE = """
import json
import os
import sys

sys.argv = json.loads(sys.argv[1])
import airflow

print(json.dumps({"home": os.environ["AIRFLOW_HOME"], "psycopg2": "psycopg2" in sys.modules}))
"""


@pytest.mark.parametrize(
    ("argv", "isolated"),
    [
        pytest.param(
            ["airflow", "run", "pipeline.py", "--no-db", "--task", "t"], True, id="without-a-database"
        ),
        pytest.param(["airflow", "run", "pipeline.py", "--task", "t"], False, id="with-a-database"),
        pytest.param(["/work/dag.py", "--no-db", "--task", "t"], True, id="dag-file-as-a-script"),
        pytest.param(["/work/maintenance.py", "--no-db"], False, id="script-of-a-deployment"),
    ],
)
def test_importing_airflow_connects_no_database_driver_for_a_run_without_a_database(tmp_path, argv, isolated):
    pytest.importorskip("psycopg2")
    deployment_home = tmp_path / "deployment"
    deployment_home.mkdir()
    env = {
        "PATH": "/usr/bin:/bin",
        "AIRFLOW_HOME": str(deployment_home),
        "AIRFLOW__DATABASE__SQL_ALCHEMY_CONN": "postgresql+psycopg2://nobody:nope@127.0.0.1:1/airflow",
    }

    done = subprocess.run(
        [sys.executable, "-c", textwrap.dedent(PROBE), json.dumps(argv)],
        env=env,
        capture_output=True,
        text=True,
        timeout=120,
        check=False,
    )

    assert done.returncode == 0, done.stderr
    seen = json.loads(done.stdout.splitlines()[-1])
    assert seen["psycopg2"] is not isolated
    assert (seen["home"] != str(deployment_home)) is isolated
