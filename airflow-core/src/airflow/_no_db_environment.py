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
Keep the Airflow configuration of the shell out of a process that runs a task with ``--no-db``.

``airflow run FILE --no-db --task ID``, ``python -m airflow run ...`` and a Dag file run as a script with
``--no-db --task ID`` start with whatever the shell holds: a deployment's metadata database, Execution API and
secrets backend. The run's task process gets none of it, and neither does the process that starts it: Airflow
reads its configuration when it is first imported, and connects its database driver then, so this runs before
that import, from ``airflow/__init__.py``.

Every ``import airflow`` runs this, a deployment's own processes included, so what it takes for a process to be
a run is as narrow as the commands above: the script form needs both options, which ``DAG.run()`` needs too.

This module imports only the standard library, and nothing else from Airflow.
"""

from __future__ import annotations

import atexit
import os
import shutil
import sys
import tempfile
from collections.abc import MutableMapping, Sequence

# ``--no-d`` is the shortest abbreviation argparse takes for the option, among ``--no-history`` and ``--no-retries``.
NO_DB_FLAGS = ("--no-db", "--no-d")
TASK_OPTION = "--task"
# The names ``airflow.sdk.definitions._internal.local_run_settings`` drops from the environment of a run, kept
# the same by a test there.
SETTING_PREFIX = "AIRFLOW__"
DROPPED_NAMES = ("AIRFLOW_HOME", "AIRFLOW_CONFIG")
DROPPED_PREFIXES = ("_AIRFLOW", "__AIRFLOW")
# A run's secrets backend takes its credentials from these, so they stay for the run's process to inherit.
KEPT_PREFIX = "AIRFLOW__SECRETS__BACKEND_KWARG__"
CONSOLE_SCRIPT_NAMES = ("airflow", "airflow.exe")


def is_no_db_run(argv: Sequence[str], orig_argv: Sequence[str]) -> bool:
    """
    Whether this process was started to run a task without a database.

    That is the ``airflow`` command's ``run`` with ``--no-db``, the same as ``python -m airflow``, or a Python
    file run as a script that is given ``--no-db`` and ``--task``, as a Dag file is with ``DAG.run()``, which
    refuses ``--no-db`` without a task. Another script that has a ``--no-db`` option of its own is no run.
    """
    options = argv[1:]
    if "--" in options:
        options = options[: options.index("--")]
    if not any(option in NO_DB_FLAGS for option in options):
        return False
    if os.path.basename(argv[0]) in CONSOLE_SCRIPT_NAMES:
        return argv[1:2] == ["run"]
    # ``python -m airflow`` imports the package before it sets ``sys.argv``, so it is the original arguments
    # that tell: ``python [options] -m airflow run ...``, or ``-mairflow``.
    for position, argument in enumerate(orig_argv[1:], start=1):
        if argument.endswith(".py"):
            break
        if argument == "-m":
            module, command = orig_argv[position + 1 : position + 2], orig_argv[position + 2 : position + 3]
        elif argument.startswith("-m") and not argument.startswith("--"):
            module, command = [argument[2:]], orig_argv[position + 1 : position + 2]
        else:
            continue
        # Python sets argv[0] of a module it runs to the module's file, which ends in ".py" as a script's does.
        return module in (["airflow"], ["airflow.__main__"]) and command == ["run"]
    return argv[0].endswith(".py") and any(is_task_option(option) for option in options)


def is_task_option(option: str) -> bool:
    """Whether ``option`` is ``--task``, or an abbreviation of it that argparse takes, as ``--ta`` or ``--task=ID``."""
    name = option.split("=", 1)[0]
    return len(name) >= len("--t") and TASK_OPTION.startswith(name)


def get_isolated_environment(environ: MutableMapping[str, str]) -> dict:
    """Return ``environ`` without the Airflow configuration of the shell: its settings, home and config file."""
    return {
        name: value
        for name, value in environ.items()
        if name.startswith(KEPT_PREFIX)
        or not (name in DROPPED_NAMES or name.startswith((SETTING_PREFIX, *DROPPED_PREFIXES)))
    }


def isolate_environment_if_requested() -> None:
    """Drop the shell's Airflow configuration from this process, if it was started to run a task with --no-db."""
    if not sys.argv or not is_no_db_run(sys.argv, getattr(sys, "orig_argv", sys.argv)):
        return
    isolated = get_isolated_environment(os.environ)
    os.environ.clear()
    os.environ.update(isolated)
    # A home of its own, empty: Airflow reads ``airflow.cfg`` from the home, and the default is the user's.
    home = tempfile.mkdtemp(prefix="airflow-no-db-")
    atexit.register(shutil.rmtree, home, ignore_errors=True)
    os.environ["AIRFLOW_HOME"] = home


isolate_environment_if_requested()
