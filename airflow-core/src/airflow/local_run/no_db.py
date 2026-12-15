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
Run one task of a Dag file for a single attempt, with no metadata database.

Started as ``python -m airflow.local_run.no_db REQUEST_FILE`` by
:func:`airflow.sdk.definitions.local_run.run_dag_file` with ``no_db=True``. The task runs as on a worker: the
task supervisor starts it in a process of its own, with its runtime's coordinator, and its task runner and API
client are the ones a deployment runs. Only the server they talk to is replaced, by an Execution API that keeps
the attempt's data in memory (:mod:`airflow.sdk.testing._execution_api`).
"""

from __future__ import annotations

import ctypes
import getpass
import json
import logging
import math
import os
import pickle
import shutil
import signal
import sys
import threading
import time
from collections.abc import Iterator, Mapping
from contextlib import contextmanager, suppress
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import TYPE_CHECKING, Any, TypeVar, cast
from uuid import uuid4

import psutil
import structlog

from airflow import settings
from airflow._shared.timezones import timezone
from airflow.local_run import BUNDLE_NAME
from airflow.local_run.logs import configure_terminal_logging
from airflow.local_run.runner import (
    OUTPUT_REPR,
    ConfigSetupError,
    DagFileSetupError,
    LauncherWatch,
    LocalRunSetupError,
    UsageSetupError,
    build_scheduler_dag,
    check_params,
    check_project_secrets_backend,
    get_input_task,
    has_multiple_outputs,
    import_dag_file,
    install_interrupt_handlers,
    is_plain_dict,
    prepare_supervised_tries,
    report,
    select_dag,
    suggest_ids,
    write_result,
)
from airflow.local_run.runtimes import (
    check_native_task_routes,
    check_project_coordinators,
    find_native_dag_importer,
    iter_bound_outputs,
    parse_native_dag_file,
    warn_if_built_before_its_sources,
)
from airflow.local_run.supervised import (
    SupervisedTries,
    _signal_groups,
    find_descendants,
    get_coordinator,
    stop_processes,
)
from airflow.models.task_coordinates import enclosing_loop
from airflow.sdk import DAG
from airflow.sdk._shared.secrets_masker import redact
from airflow.sdk.api.datamodels._generated import (
    BundleInfo,
    DagRun,
    DagRunState,
    DagRunType,
    TaskInstance,
    TIDeferredStatePayload,
    TIRescheduleStatePayload,
    TIRunContext,
)
from airflow.sdk.bases.decorator import DecoratedOperator
from airflow.sdk.coordinators.python import PythonCoordinator  # noqa: SDK001
from airflow.sdk.definitions._internal.expandinput import (
    DecoratedExpandInput,
    DictOfListsExpandInput,
    ListOfDictsExpandInput,
)
from airflow.sdk.definitions._internal.local_run_settings import ATTEMPT_ENV
from airflow.sdk.definitions._internal.loop import get_enclosing_loop
from airflow.sdk.definitions._internal.types import is_arg_set
from airflow.sdk.definitions.local_run import (
    LAUNCHER_DIRECTORY_PREFIX,
    LOCAL_RUN_ENV,
    NO_DB_UNFINISHED_STATES,
    PROTOCOL_VERSION,
    allow_classes_defined_in,
    find_loaded_module,
    get_setup_error_kind,
)
from airflow.sdk.definitions.xcom_arg import ConcatXComArg, MapXComArg, PlainXComArg, XComArg, ZipXComArg
from airflow.sdk.exceptions import LocalRunError  # noqa: SDK001
from airflow.sdk.execution_time.coordinator import TaskLaunchError  # noqa: SDK001
from airflow.sdk.execution_time.supervisor import _fail_task_before_runtime, block_orm_access
from airflow.sdk.serde import CLASSNAME, DATA, deserialize
from airflow.sdk.testing._execution_api import InMemoryExecutionAPI
from airflow.serialization.definitions.baseoperator import SerializedBaseOperator
from airflow.serialization.definitions.mappedoperator import SerializedMappedOperator
from airflow.serialization.encoders import coerce_to_core_timetable
from airflow.serialization.serialized_objects import DagSerialization
from airflow.serialization.stub_arg_bindings import build_arg_bindings

if TYPE_CHECKING:
    from collections.abc import Callable

    from pendulum import DateTime
    from structlog.typing import FilteringBoundLogger

    from airflow.executors.workloads import ExecuteTask
    from airflow.sdk.api.client import Client  # noqa: SDK001
    from airflow.serialization.definitions.dag import SerializedDAG

_T = TypeVar("_T")
TASK_STATE_FILE_VERSION = 1
XCOM_RETURN_KEY = "return_value"
# What the one run of a database-free attempt is called.
RUN_ID_PREFIX = "local__"
# How often the processes started below the attempt are noted down, so that one that leaves its parent and
# its process group, and starts with an environment of its own, can still be stopped.
DESCENDANT_POLL_INTERVAL = 0.25
# From <linux/prctl.h>: the processes below a process that sets it are re-parented to it when their parent ends.
PR_SET_CHILD_SUBREAPER = 36
CAN_ADOPT_ORPHANS = sys.platform == "linux"
# What the supervisor blocks so that no code of a Dag reaches the database; a runtime that parses a Dag file
# imports airflow, which needs a setting that parses.
DATABASE_SETTINGS = ("AIRFLOW__DATABASE__SQL_ALCHEMY_CONN", "AIRFLOW__CORE__SQL_ALCHEMY_CONN")
NOT_AN_INPUT = (
    "--input cannot give: it supplies the return value of a task, or the keys of it when the task has "
    "multiple_outputs"
)


@dataclass
class Attempt:
    """What the supervisor needs to start the task process; the fields of the workload that a worker is sent."""

    ti: TaskInstance
    dag_rel_path: str
    bundle_info: BundleInfo


class SupervisedAttempt(SupervisedTries):
    """
    Run the one attempt of a task in a process of its own, as :class:`SupervisedTries` runs a try.

    A try there is bound to a database row; an attempt here has an in-memory Execution API instead, so there
    is no session. Stopping the running attempt, and everything it started, works the same.
    """

    def __init__(self, *, fork_server: Any = None) -> None:
        # SupervisedTries only uses its session to run and resume tries of a Dag run, which this does not.
        super().__init__(session=None, fork_server=fork_server)  # type: ignore[arg-type]

    def _wait_for_try(self, running: Callable[[], list[int]], wait: Callable[[], _T]) -> _T:
        """
        Wait for the attempt, then stop what it left running, whether it finished, failed or was stopped.

        A supervisor ends with its task's process, and a command the task started outlives it, in its group or
        out of it. The process group of the task's process is stopped, and so is every process that still has
        the environment this attempt gave its task, or was seen below this process while the attempt ran, or is
        below it once the try ended (on Linux, where it adopts what the try's processes leave behind).
        """
        seen: set[psutil.Process] = set()
        stop_watching = threading.Event()
        watcher = threading.Thread(target=self._note_descendants, args=(seen, stop_watching), daemon=True)
        watcher.start()
        try:
            return super()._wait_for_try(running, wait)
        finally:
            stop_watching.set()
            watcher.join()
            self._note_descendants_now(seen)
            leftovers = [*seen]
            try:
                _signal_groups(running(), signal.SIGKILL)
                leftovers = [*{*self.find_attempt_processes(), *seen}]
                stop_processes(leftovers)
            finally:
                # An interrupt while the ones that ignore SIGTERM are waited for must not leave them running.
                for process in leftovers:
                    with suppress(psutil.Error):
                        process.kill()

    def _note_descendants(self, seen: set[psutil.Process], stop_watching: threading.Event) -> None:
        """
        Add the processes below this one to ``seen`` until told to stop.

        A process that starts with an environment of its own and leaves its parent's process group, as a
        command a task starts in the background may, carries nothing else to recognize it by once its parent
        has ended. One that ends its parent within a poll of its start is not seen, except on Linux, where this
        process adopts it and the last look finds it.
        """
        while not stop_watching.wait(DESCENDANT_POLL_INTERVAL):
            self._note_descendants_now(seen)

    def _note_descendants_now(self, seen: set[psutil.Process]) -> None:
        fork_server_pid = self._fork_server.pid if self._fork_server is not None else None
        seen.update(process for process in find_descendants(os.getpid()) if process.pid != fork_server_pid)

    def find_attempt_processes(self) -> list[psutil.Process]:
        """Return the processes started for this attempt that are still running, however far they got from it."""
        own = {os.getpid()}
        if self._fork_server is not None:
            own.add(self._fork_server.pid)
        found = []
        for process in psutil.process_iter():
            if process.pid in own:
                continue
            with suppress(psutil.Error, OSError):
                if process.environ().get(ATTEMPT_ENV) == os.environ[ATTEMPT_ENV]:
                    found.append(process)
        return found

    def run_attempt(self, attempt: Attempt, client: Client, task_log: FilteringBoundLogger) -> str | None:
        """
        Run the attempt and return the state its supervisor reported, or None if its runtime did not launch.

        ``task_log`` takes the message of a runtime that did not launch.
        """
        # Duck-types as the workload a worker is sent, as the task instance does for the supervisor.
        workload = cast("ExecuteTask", attempt)
        # The supervisor sends the task's log to the logger it is given, and to its own, which writes to the
        # terminal. An attempt has no log file to give it, so what it is given writes only what the supervisor
        # logs about the task's process, such as how it died, which the task's log does not carry.
        discard = structlog.wrap_logger(
            structlog.ReturnLogger(), processors=[_forward_supervisor_events(task_log)]
        )
        try:
            coordinator = get_coordinator(attempt.ti.queue)
            if isinstance(coordinator, PythonCoordinator):
                return self._run_python_try(workload, client, discard)
            return self._run_coordinator_try(coordinator, workload, client, discard)
        except TaskLaunchError as e:
            _fail_task_before_runtime(ti=attempt.ti, client=client, logger=task_log, error=e)  # type: ignore[arg-type]
            return None


def _forward_supervisor_events(task_log: FilteringBoundLogger) -> Callable[..., Any]:
    def forward(logger: Any, method_name: str, event_dict: dict[str, Any]) -> Any:
        # What the task logged or printed names its logger or carries the time it sent; the supervisor's own
        # events do neither.
        if not {"logger", "timestamp", "invalid_timestamp"} & event_dict.keys():
            getattr(task_log, method_name)(event_dict.pop("event"), **event_dict)
        raise structlog.DropEvent

    return forward


def main(argv: list[str]) -> int:
    request = json.loads(Path(argv[0]).read_text())
    result_path = Path(request["result_path"])
    watch = LauncherWatch(request.get("parent_pid"))
    try:
        if request.get("version") != PROTOCOL_VERSION:
            raise ConfigSetupError(f"Unsupported local run request version {request.get('version')!r}")
        payload = execute(request, watch)
    except LocalRunSetupError as e:
        payload = {"version": PROTOCOL_VERSION, "error": str(e), "error_kind": e.kind}
    except LocalRunError as e:
        payload = {"version": PROTOCOL_VERSION, "error": str(e), "error_kind": get_setup_error_kind(e)}
    except KeyboardInterrupt:
        payload = {"version": PROTOCOL_VERSION, "cancelled": True}
    watch.stop()
    write_result(result_path, payload)
    if watch.is_orphaned() and result_path.parent.name.startswith(LAUNCHER_DIRECTORY_PREFIX):
        # No one is left to read the result or to remove what the launcher made for this attempt.
        shutil.rmtree(result_path.parent, ignore_errors=True)
    if payload.get("cancelled"):
        return 130
    if payload.get("error"):
        return 2
    return 0 if payload["state"] == "success" else 1


def execute(request: dict[str, Any], watch: LauncherWatch) -> dict[str, Any]:
    os.environ[LOCAL_RUN_ENV] = "1"
    # Before the fork server, which would not inherit it, forks the task's processes.
    adopt_orphaned_processes()
    # Forked first, before the Dag file is imported or logging is routed: the task process starts from this
    # process's state as of now, as a worker's does.
    fork_server = prepare_supervised_tries()
    watch.start()
    configure_no_db_logging()
    database_settings = {name: os.environ[name] for name in DATABASE_SETTINGS if name in os.environ}
    # The task process refuses the metadata database as on a worker; so does this one, which has no use for it.
    block_orm_access()
    try:
        return run_requested_task(request, fork_server, database_settings)
    finally:
        if fork_server is not None:
            fork_server.close()


def adopt_orphaned_processes() -> None:
    """
    On Linux, become the parent of the processes below this one whose own parent ends.

    A process that a task forks without starting a new program, and that leaves the task's session, would be
    re-parented outside this process when the task's process ends. Its environment cannot name it either: the
    task's process title overwrites the start of the environment it inherited, and it reads as empty.
    """
    if not CAN_ADOPT_ORPHANS:
        return
    if ctypes.CDLL(None, use_errno=True).prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) != 0:
        report(
            f"Cannot adopt what the task leaves running (errno {ctypes.get_errno()}): a process it forks and "
            "detaches may keep running after the attempt"
        )


def configure_no_db_logging() -> None:
    """Show the task's whole log on stderr: an attempt without a database keeps no log to read afterwards."""
    factory = structlog.get_config()["logger_factory"]
    if getattr(factory, "io", sys.stderr) is None:
        factory.io = sys.stderr
    configure_terminal_logging()


@contextmanager
def restore_database_settings(settings_to_restore: Mapping[str, str]) -> Iterator[None]:
    """Give a process started in this block the database settings the run started with, not the blocked ones."""
    blocked = {name: os.environ[name] for name in DATABASE_SETTINGS if name in os.environ}
    for name in DATABASE_SETTINGS:
        if name in settings_to_restore:
            os.environ[name] = settings_to_restore[name]
        else:
            os.environ.pop(name, None)
    try:
        yield
    finally:
        os.environ.update(blocked)


def run_requested_task(
    request: dict[str, Any], fork_server: Any, database_settings: Mapping[str, str]
) -> dict[str, Any]:
    source = Path(request["source"])
    root = Path(settings.DAGS_FOLDER)
    check_project_secrets_backend()
    check_project_coordinators()
    importer = find_native_dag_importer(source, root)
    dag: DAG | SerializedDAG
    if importer is None:
        parsed = import_dag_file(source, root)
        # A bag can also hold serialized Dags from other language importers; only SDK Dags run in-process.
        dag = select_dag(
            {found_id: found for found_id, found in parsed.dags.items() if isinstance(found, DAG)},
            request.get("dag_id"),
            source,
        )
    else:
        warn_if_built_before_its_sources(source, root, importer)
        with restore_database_settings(database_settings):
            serialized = parse_native_dag_file(source, root)
        selected = select_dag(
            {found.dag_id: found for found in serialized.serialized_dags}, request.get("dag_id"), source
        )
        dag = DagSerialization.from_dict(selected.data)
        check_native_task_routes(dag, importer)
    task = get_task(dag, request["task_id"])
    map_index = request.get("map_index", -1)
    refuse_unsupported_task(task, map_index)
    refuse_unsupported_reads(dag, task)
    scheduler_dag = build_scheduler_dag(dag)
    check_params(scheduler_dag, request.get("run_conf"))
    inputs = build_inputs(dag, task, request.get("inputs") or {})
    check_map_index(task, map_index, request.get("inputs") or {})

    started = time.monotonic()
    now = timezone.coerce_datetime(timezone.utcnow())
    run_id = f"{RUN_ID_PREFIX}{now.isoformat()}"
    ti = TaskInstance(
        id=uuid4(),
        task_id=task.task_id,
        dag_id=dag.dag_id,
        run_id=run_id,
        try_number=1,
        dag_version_id=uuid4(),
        map_index=map_index,
        queue=task.queue,
    )
    api = InMemoryExecutionAPI(
        run_context=build_run_context(
            scheduler_dag,
            task,
            run_id,
            now,
            request.get("run_conf"),
            logical_date=request.get("logical_date"),
            data_interval=request.get("data_interval"),
        ),
        ti_id=ti.id,
    )
    for (upstream_id, key, upstream_index), value in inputs.items():
        api.xcoms[dag.dag_id, run_id, upstream_id, key, upstream_index] = value
    state_file = Path(request["state_file"]) if request.get("state_file") else None
    if state_file is not None:
        check_task_state_can_be_saved(state_file)
        if request.get("keep_task_state"):
            read_task_state(state_file, dag.dag_id, task.task_id, map_index, api)
    attempt = Attempt(
        ti=ti, dag_rel_path=source.relative_to(root).as_posix(), bundle_info=BundleInfo(name=BUNDLE_NAME)
    )
    label = label_task(task.task_id, map_index)
    report(f"Running task {label!r} of Dag {dag.dag_id!r} from {source.name} without a database")
    runner = SupervisedAttempt(fork_server=fork_server)
    interrupted = run_attempt(runner, attempt, api)
    if state_file is not None:
        write_task_state(state_file, dag.dag_id, task.task_id, map_index, api)
    state = "failed" if api.outcome is None else api.outcome.state
    # An input that holds no output, a None or an empty list, is not one that nobody gave.
    given_nothing = {
        task_id for task_id, value in (request.get("inputs") or {}).items() if value is None or value == []
    }
    report_attempt(dag, task, map_index, state, api, cancelled=interrupted, given_nothing=given_nothing)
    payload = collect_result(
        dag.dag_id, run_id, task.task_id, map_index, state, api, source=source, cancelled=interrupted
    )
    report(summarize_attempt(payload, time.monotonic() - started, state_file))
    return payload


def run_attempt(runner: SupervisedAttempt, attempt: Attempt, api: InMemoryExecutionAPI) -> bool:
    """
    Run ``attempt`` against ``api`` and return whether it was interrupted.

    An interrupt stops the attempt's process and what it started, and is then recorded as a cancelled attempt.
    """
    interrupted = False

    def handle_interrupt(signum: int, frame: Any) -> None:
        nonlocal interrupted
        interrupted = True
        # Further Ctrl-C presses would interrupt recording the cancellation.
        for interrupt in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
            signal.signal(interrupt, signal.SIG_IGN)
        if not runner.stop():
            raise KeyboardInterrupt

    task_log = structlog.get_logger(logger_name="task").bind(
        ti_id=str(attempt.ti.id), task_id=attempt.ti.task_id
    )
    install_interrupt_handlers(handle_interrupt)
    try:
        runner.run_attempt(attempt, api.build_client(), task_log)
    except KeyboardInterrupt:
        interrupted = True
    return interrupted


def get_task(dag: DAG | SerializedDAG, task_id: str) -> Any:
    if not dag.has_task(task_id):
        raise UsageSetupError(
            f"Dag {dag.dag_id!r} has no task {task_id!r}.{suggest_ids(task_id, dag.task_ids)}"
        )
    return dag.task_dict[task_id]


def label_task(task_id: str, map_index: int) -> str:
    return task_id if map_index < 0 else f"{task_id}[{map_index}]"


def refuse_unsupported_task(task: Any, map_index: int) -> None:
    """Refuse a task that needs what the in-memory Execution API does not hold, or a map index it lacks."""
    if task.get_closest_mapped_task_group() is not None:
        raise UsageSetupError(
            f"--no-db cannot run {task.task_id!r}: it is in a mapped task group, which no input can give a "
            "map index to run"
        )
    if task.is_mapped and map_index < 0:
        raise UsageSetupError(
            f"--no-db cannot run {task.task_id!r} without a map index: it is mapped, so name the one to run, "
            f"as in --task '{task.task_id}[0]'"
        )
    if not task.is_mapped and map_index >= 0:
        raise UsageSetupError(
            f"--no-db cannot run {label_task(task.task_id, map_index)!r}: {task.task_id!r} is not mapped, "
            "so it has no map index"
        )
    if find_enclosing_loop(task) is not None:
        raise UsageSetupError(f"--no-db cannot run {task.task_id!r}: it is in a loop")
    if task.inlets or task.outlets:
        raise UsageSetupError(
            f"--no-db cannot run {task.task_id!r}: it declares asset inlets or outlets, whose events a "
            "database records"
        )
    if getattr(task, "run_as_user", None):
        raise UsageSetupError(f"--no-db cannot run {task.task_id!r}: its run_as_user needs a worker")


def find_enclosing_loop(task: Any) -> Any:
    """Return the loop ``task`` is in, or None. The SDK's helper does not see the serialized groups of a native Dag."""
    if isinstance(task, (SerializedBaseOperator, SerializedMappedOperator)):
        return enclosing_loop(task)
    return get_enclosing_loop(task)


def find_ungivable_scope(task: Any) -> str | None:
    """Name the mapped task group or the loop ``task`` is in, where no ``--input`` can stand in for its output."""
    if (group := task.get_closest_mapped_task_group()) is not None:
        return f"the mapped task group {group.group_id!r}"
    if (loop := find_enclosing_loop(task)) is not None:
        return f"the loop {loop.group_id!r}"
    return None


def refuse_unsupported_reads(dag: DAG | SerializedDAG, task: Any) -> None:
    """Refuse a task that reads the output of one in a mapped task group or a loop, which no input can give."""
    for producer_id in dict.fromkeys(upstream_id for upstream_id, _ in iter_read_outputs(task)):
        if (producer := dag.task_dict.get(producer_id)) is None:
            continue
        if (scope := find_ungivable_scope(producer)) is not None:
            raise UsageSetupError(
                f"--no-db cannot run {task.task_id!r}: it reads the output of {producer_id!r}, a task of {scope}, "
                "which no input can give"
            )


def iter_read_outputs(task: Any) -> Iterator[tuple[str, str]]:
    """Yield the ID of each task whose XCom ``task``'s arguments read, with the XCom's key."""
    if isinstance(task, SerializedBaseOperator):
        for upstream_id in iter_bound_outputs(task):
            yield upstream_id, XCOM_RETURN_KEY
        return
    if task.is_mapped:
        # What a mapped task reads is what it expands over, and its arguments that are the same for every index.
        references = [*task._get_specified_expand_input().iter_references()]
        references.extend(XComArg.iter_xcom_references(task.partial_kwargs))
    else:
        references = [*XComArg.iter_xcom_references(task)]
    for upstream, key in references:
        yield upstream.task_id, key


def get_expansion_length(task: Any, inputs: Mapping[str, Any]) -> int | None:
    """
    Return how many map indexes the mapped ``task`` has, or None if that takes running a task to tell.

    The lists it can count are those the Dag file holds and the return values ``inputs`` give, on their own or
    mapped, zipped or concatenated on the way; what an upstream task would compute is not counted.
    """
    if not hasattr(task, "_get_specified_expand_input"):
        return None
    expand_input = task._get_specified_expand_input()
    if isinstance(expand_input, DecoratedExpandInput):
        expand_input = expand_input.delegate
    if isinstance(expand_input, DictOfListsExpandInput):
        lengths = [get_source_length(source, inputs) for source in expand_input.value.values()]
        return None if None in lengths else math.prod(cast("list[int]", lengths))
    if isinstance(expand_input, ListOfDictsExpandInput):
        return get_source_length(expand_input.value, inputs)
    return None


def get_source_length(source: Any, inputs: Mapping[str, Any]) -> int | None:
    """
    Return how many items a mapped task's source has, or None if only running a task would tell.

    :raises UsageSetupError: the source is the return value of a task that ``inputs`` gives as something a task
        cannot expand over.
    """
    if isinstance(source, MapXComArg):
        return get_source_length(source.arg, inputs)
    if isinstance(source, (ZipXComArg, ConcatXComArg)):
        lengths = [get_source_length(arg, inputs) for arg in source.args]
        if None in lengths:
            return None
        counts = cast("list[int]", lengths)
        if isinstance(source, ConcatXComArg):
            return sum(counts)
        return max(counts) if is_arg_set(source.fillvalue) else min(counts)
    if type(source) is PlainXComArg:
        # A task cannot expand over a key of an XCom other than its return value.
        task_id = source.operator.task_id
        return count_input_items(task_id, inputs[task_id]) if task_id in inputs else None
    return len(source) if isinstance(source, (list, tuple, dict)) else None


def count_input_items(task_id: str, value: Any) -> int:
    """Return how many items the serialized input for ``task_id`` has, if a mapped task can expand over it."""
    if isinstance(value, dict) and CLASSNAME in value:
        # What serde stores of a tuple; any other class it wraps (a set, an array) is not one to expand over.
        if value[CLASSNAME] == "builtins.tuple":
            return len(value[DATA])
        found = f"a {value[CLASSNAME]}"
    elif isinstance(value, (list, dict)):
        return len(value)
    else:
        found = "null" if value is None else repr(value)
    raise UsageSetupError(
        f"--no-db cannot expand over the input for {task_id!r}: it is {found}, and a mapped task expands over "
        "a list or an object"
    )


def check_map_index(task: Any, map_index: int, inputs: Mapping[str, Any]) -> None:
    """
    Refuse a map index that the mapped task does not have, or that cannot be told to be one it has.

    The runtime takes an index past the end of what a task expands over modulo its length, so the task would run
    on the data of another item and succeed.
    """
    if map_index < 0:
        return
    label = label_task(task.task_id, map_index)
    if (length := get_expansion_length(task, inputs)) is None:
        # A native Dag's expansion is serialized for the scheduler, which counts it with a database.
        if isinstance(task, SerializedMappedOperator):
            return
        raise UsageSetupError(
            f"--no-db cannot run {label!r}: the Dag file and the inputs do not tell how many items "
            f"{task.task_id!r} expands over, so there is no telling that {map_index} is one of its map indexes"
        )
    if map_index < length:
        return
    if length == 0:
        raise UsageSetupError(
            f"--no-db cannot run {label!r}: {task.task_id!r} expands over nothing, so it has no map index"
        )
    raise UsageSetupError(
        f"--no-db cannot run {label!r}: {task.task_id!r} expands over {length} "
        f"item{'' if length == 1 else 's'}, so its map indexes are 0 to {length - 1}"
    )


def list_input_tasks(task: Any) -> str:
    """Return the tasks ``--input`` can give a value for to ``task``, as an error says them."""
    return ", ".join(sorted(task.upstream_task_ids)) or "none: it has no upstream tasks"


def build_inputs(
    dag: DAG | SerializedDAG, task: Any, inputs: Mapping[str, Any]
) -> dict[tuple[str, str, int], Any]:
    """
    Return the XComs the task reads, by ``(task_id, key, map_index)``, from ``inputs``.

    The value of each is serialized. A mapped task's input is the list of what its map indexes returned, which
    gives one XCom for each index.

    :raises UsageSetupError: an input is for a task the selected one cannot read, or one it reads has none.
    """
    values: dict[tuple[str, str, int], Any] = {}
    given: set[tuple[str, str]] = set()
    for task_id, value in inputs.items():
        if not dag.has_task(task_id):
            raise UsageSetupError(f"Dag {dag.dag_id!r} has no task {task_id!r} to give an input for")
        if task_id not in task.upstream_task_ids:
            raise UsageSetupError(
                f"{task_id!r} is not directly upstream of {task.task_id!r}; inputs are for {list_input_tasks(task)}"
            )
        upstream = get_input_task(dag, task_id)
        if (scope := find_ungivable_scope(upstream)) is not None:
            raise UsageSetupError(f"{task_id!r} is in {scope}, where no input can stand in for its output")
        if upstream.is_mapped:
            if not isinstance(value, list):
                raise UsageSetupError(
                    f"{task_id!r} is mapped, so its input is a JSON list of the outputs of its map indexes"
                )
            outputs = dict(enumerate(value))
        else:
            outputs = {-1: value}
        multiple = has_multiple_outputs(upstream)
        if multiple and not all(output is None or is_plain_dict(output) for output in outputs.values()):
            raise UsageSetupError(
                f"{task_id!r} has multiple_outputs, so its input must be a JSON "
                + ("list of objects" if upstream.is_mapped else "object")
            )
        given.add((task_id, XCOM_RETURN_KEY))
        for map_index, output in outputs.items():
            # A try that returned None leaves no XCom, as in any run.
            if output is None:
                continue
            values[task_id, XCOM_RETURN_KEY, map_index] = output
            if multiple:
                given.update((task_id, key) for key in output)
                values.update(((task_id, key, map_index), item) for key, item in output.items())
    for upstream_id, key in iter_read_outputs(task):
        if (upstream_id, key) in given:
            continue
        if key == XCOM_RETURN_KEY:
            raise UsageSetupError(
                f"{task.task_id!r} reads the output of {upstream_id!r}, which no input gives: "
                f"supply it with --input {upstream_id}=JSON"
            )
        if has_multiple_outputs(get_input_task(dag, upstream_id)):
            if (upstream_id, XCOM_RETURN_KEY) in given:
                raise UsageSetupError(
                    f"{task.task_id!r} reads the key {key!r} of {upstream_id!r}, which its input does not have"
                )
            raise UsageSetupError(
                f"{task.task_id!r} reads the key {key!r} of {upstream_id!r}, which no input gives: "
                f"supply it with --input {upstream_id}=JSON, an object that has {key!r}"
            )
        raise UsageSetupError(
            f"{task.task_id!r} reads the XCom {key!r} of {upstream_id!r}, which {NOT_AN_INPUT}"
        )
    return values


def build_run_context(
    dag: SerializedDAG,
    task: Any,
    run_id: str,
    now: DateTime,
    run_conf: dict[str, Any] | None,
    *,
    logical_date: str | None = None,
    data_interval: tuple[str, str] | list[str] | None = None,
) -> TIRunContext:
    """
    Return what starting the task answers: a manual run with this attempt as its only try, and no retries.

    The logical date is ``logical_date``, or when the attempt starts. The data interval is ``data_interval``, or
    the one the Dag's timetable gives a manual run on that date.
    """
    logical = timezone.parse(logical_date) if logical_date else now
    if data_interval is not None:
        interval_start, interval_end = (timezone.parse(date) for date in data_interval)
    else:
        try:
            inferred = coerce_to_core_timetable(dag.timetable).infer_manual_data_interval(run_after=logical)
        # A timetable is user code, and one only the scheduler can resolve raises what it likes.
        except Exception as e:
            raise UsageSetupError(
                f"The timetable of Dag {dag.dag_id!r} gives no data interval for a manual run "
                f"({type(e).__name__}: {e}); give one with --data-interval START/END, and the logical date "
                "with --logical-date"
            ) from None
        interval_start, interval_end = inferred.start, inferred.end
    dag_run = DagRun(
        dag_id=dag.dag_id,
        run_id=run_id,
        logical_date=logical,
        data_interval_start=interval_start,
        data_interval_end=interval_end,
        run_after=now,
        start_date=now,
        end_date=None,
        run_type=DagRunType.MANUAL,
        state=DagRunState.RUNNING,
        conf=run_conf or {},
        consumed_asset_events=[],
        partition_key=None,
        triggering_user_name=get_user_name(),
    )
    return TIRunContext(
        dag_run=dag_run, max_tries=0, should_retry=False, start_date=now, **build_stub_context(task)
    )


def get_user_name() -> str | None:
    """Return the user who runs this, who triggers the one run, or None where the system does not name one."""
    with suppress(KeyError, OSError):
        return getpass.getuser()
    return None


def build_stub_context(task: Any) -> dict[str, Any]:
    """Return what the Execution API adds to a stub task's context at its start: arguments and timeout."""
    if not getattr(task, "is_stub", False):
        return {}
    context: dict[str, Any] = {}
    if isinstance(task, SerializedBaseOperator):
        # Its runtime parsed them with the Dag, and the Execution API sends them as they are.
        if task.arg_bindings:
            context["arg_bindings"] = task.arg_bindings
    else:
        if isinstance(task, DecoratedOperator):
            try:
                if arg_bindings := build_arg_bindings(task):
                    context["arg_bindings"] = arg_bindings
            except ValueError as error:
                raise DagFileSetupError(str(error)) from None
    if task.execution_timeout is not None:
        context["execution_timeout"] = task.execution_timeout.total_seconds()
    return context


def read_task_state(path: Path, dag_id: str, task_id: str, map_index: int, api: InMemoryExecutionAPI) -> None:
    """Start ``api``'s task state from what an earlier attempt saved in ``path``; a file that is not there is none."""
    try:
        data = json.loads(path.read_text())
    except FileNotFoundError:
        report(f"{path} does not exist yet, so the task starts with no task state")
        return
    except (OSError, ValueError) as e:
        raise UsageSetupError(f"The state file {path} cannot be read: {e}") from None
    if (
        not isinstance(data, dict)
        or data.get("version") != TASK_STATE_FILE_VERSION
        or not isinstance(data.get("state"), dict)
        or not isinstance(data.get("expires_at"), dict)
        or not isinstance(data.get("map_index", -1), int)
    ):
        raise UsageSetupError(f"{path} is not a state file that --no-db saved")
    saved_index = data.get("map_index", -1)
    if (data.get("dag_id"), data.get("task_id"), saved_index) != (dag_id, task_id, map_index):
        raise UsageSetupError(
            f"{path} holds the task state of task {label_task(str(data.get('task_id')), saved_index)!r} of "
            f"Dag {data.get('dag_id')!r}, not of task {label_task(task_id, map_index)!r} of Dag {dag_id!r}"
        )
    try:
        expiry = {key: datetime.fromisoformat(when) for key, when in data["expires_at"].items()}
        now = timezone.utcnow()
        expired = sorted(key for key, when in expiry.items() if when <= now)
    except (TypeError, ValueError):
        raise UsageSetupError(f"{path} is not a state file that --no-db saved") from None
    # The store of a deployment removes what has expired in a cleanup of its own; a file has none.
    api.task_state.update({key: value for key, value in data["state"].items() if key not in expired})
    api.task_state_expiry.update({key: when for key, when in expiry.items() if key not in expired})
    if expired:
        report(f"{path}: dropped the task state that had expired: {', '.join(expired)}")


def check_task_state_can_be_saved(path: Path) -> None:
    """Refuse a state file that the attempt could not save, before the task does work that would be lost."""
    directory = path.parent
    if path.is_dir():
        raise ConfigSetupError(f"The task state cannot be saved to {path}: it is a directory, not a file")
    if not directory.is_dir() or not os.access(directory, os.W_OK | os.X_OK):
        raise ConfigSetupError(
            f"The task state cannot be saved to {path}: {directory} is not a directory it can write to"
        )


def write_task_state(
    path: Path, dag_id: str, task_id: str, map_index: int, api: InMemoryExecutionAPI
) -> None:
    """Save the task state the attempt left, readable by its owner alone, replacing the file whole."""
    data = {
        "version": TASK_STATE_FILE_VERSION,
        "dag_id": dag_id,
        "task_id": task_id,
        "map_index": map_index,
        "state": api.task_state,
        "expires_at": {key: when.isoformat() for key, when in api.task_state_expiry.items()},
    }
    temporary = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    try:
        descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(descriptor, "w") as file:
            json.dump(data, file)
        os.replace(temporary, path)
    except OSError as e:
        with suppress(OSError):
            temporary.unlink()
        raise ConfigSetupError(f"The task state cannot be saved to {path}: {e}") from None


def collect_result(
    dag_id: str,
    run_id: str,
    task_id: str,
    map_index: int,
    state: str,
    api: InMemoryExecutionAPI,
    *,
    source: Path,
    cancelled: bool,
) -> dict[str, Any]:
    """Return the attempt's outcome as ``DagRunResult`` reads it; each output is pickled on its own."""
    dag_module = find_loaded_module(source)
    if dag_module is not None:
        allow_classes_defined_in(dag_module)
    outputs: dict[tuple[str, int, str], bytes] = {}
    output_reprs: dict[tuple[str, int, str], str] = {}
    output_errors: dict[tuple[str, int, str], str] = {}
    for (_, _, producer, key, stored_index), stored in api.xcoms.items():
        if producer != task_id:
            continue
        try:
            value = deserialize(stored)
            output_reprs[task_id, stored_index, key] = str(redact(OUTPUT_REPR.repr(value)))
            outputs[task_id, stored_index, key] = pickle.dumps(value)
        except Exception as e:
            output_errors[task_id, stored_index, key] = f"{type(e).__name__}: {e}"
    return {
        "version": PROTOCOL_VERSION,
        "dag_id": dag_id,
        "run_id": run_id,
        "state": "success"
        if state in ("success", "skipped")
        else state
        if state in NO_DB_UNFINISHED_STATES
        else "failed",
        "task_states": {(task_id, map_index): state},
        "outputs": outputs,
        "output_reprs": output_reprs,
        "output_errors": output_errors,
        "dag_module": dag_module,
        "failures": {},
        "ran": frozenset({(task_id, map_index)}),
        "cancelled": cancelled,
    }


def report_attempt(
    dag: DAG | SerializedDAG,
    task: Any,
    map_index: int,
    state: str,
    api: InMemoryExecutionAPI,
    *,
    cancelled: bool,
    given_nothing: set[str],
) -> None:
    """Say how the attempt ended, and what it asked for that this run cannot give."""
    task_id = task.task_id
    label = label_task(task_id, map_index)
    for refused in api.refused:
        report(
            f"  ! {label}: {refused.operation} is not supported without a database "
            f"({refused.route or f'{refused.method} {refused.path}'})"
        )
    # A task that looks for its own earlier XCom, as a retry does, finds none.
    for _, _, producer, key, pulled_index in dict.fromkeys(api.missing_xcoms):
        if producer == task_id or (key == XCOM_RETURN_KEY and producer in given_nothing):
            continue
        if (producer_task := dag.task_dict.get(producer)) is not None and (
            scope := find_ungivable_scope(producer_task)
        ):
            report(
                f"  ! {label} read its XCom {key!r} of {producer!r}, a task of {scope}, which no input can give"
            )
        elif key == XCOM_RETURN_KEY and producer in task.upstream_task_ids and pulled_index != -1:
            report(
                f"  ! {label} read its output of {producer!r} at map index {pulled_index}, which a task that "
                "is not mapped does not have"
            )
        elif key == XCOM_RETURN_KEY and producer in task.upstream_task_ids:
            report(
                f"  ! {label} read its output of {producer!r}, which no --input gave; "
                f"supply it with --input {producer}=JSON"
            )
        elif key == XCOM_RETURN_KEY:
            report(
                f"  ! {label} read its output of {producer!r}, which is not directly upstream of it, so "
                f"--input cannot give it; inputs are for {list_input_tasks(task)}"
            )
        else:
            report(f"  ! {label} read its XCom {key!r} of {producer!r}, which {NOT_AN_INPUT}")
    payload = api.outcome.payload if api.outcome is not None else None
    if cancelled:
        report(f"  ✗ {label} cancelled")
    elif state in ("success", "skipped"):
        report(f"  ✓ {label}" + (" (skipped)" if state == "skipped" else ""))
    elif state == "deferred":
        trigger = f" to {payload.classpath}" if isinstance(payload, TIDeferredStatePayload) else ""
        report(
            f"  · {label} deferred{trigger}: with no database there is no triggerer to wait for it, so the "
            "attempt ends here"
        )
    elif state == "up_for_reschedule":
        when = (
            f" for {payload.reschedule_date.isoformat()}"
            if isinstance(payload, TIRescheduleStatePayload)
            else ""
        )
        report(
            f"  · {label} asked to be rescheduled{when}: with no database there is no scheduler to run it "
            "again, so the attempt ends here"
        )
    else:
        report(f"  ✗ {label} failed")


def summarize_attempt(payload: dict[str, Any], elapsed: float, state_file: Path | None) -> str:
    """Return the closing line: how the attempt ended, and where its task state is."""
    ((task_id, _), state), *_ = payload["task_states"].items()
    if payload["cancelled"]:
        outcome = "Cancelled"
    elif payload["state"] == "success":
        outcome = "Succeeded"
    elif state in NO_DB_UNFINISHED_STATES:
        outcome = f"Ended unfinished ({state})"
    else:
        outcome = "Failed"
    kept = f" Task state saved to {state_file}." if state_file is not None else ""
    return f"{outcome} in {elapsed:.1f}s. No database or history kept.{kept}"


if __name__ == "__main__":
    code = main(sys.argv[1:])
    # Tearing down Airflow's import graph takes about half a second, which every attempt would pay.
    logging.shutdown()
    sys.stdout.flush()
    sys.stderr.flush()
    os._exit(code)
