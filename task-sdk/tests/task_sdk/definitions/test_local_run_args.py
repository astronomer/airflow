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

from datetime import UTC, datetime

import pytest

from airflow.sdk.definitions._internal.local_run_args import (
    RUN_OPTION_DEFAULTS,
    build_run_parser,
    check_run_options,
    merge_run_options,
    options_from_args,
    parse_data_interval,
    parse_logical_date,
)
from airflow.sdk.exceptions import LocalRunUsageError


@pytest.mark.parametrize(
    ("given", "command_line"),
    [
        pytest.param(
            {"connections_file": "conns.yaml"},
            {"connections_file": "./conns.yaml"},
            id="same-path-written-apart",
        ),
        pytest.param({"task_ids": [["double", 1]]}, {"task_ids": [("double", 1)]}, id="map-index-as-a-list"),
        pytest.param(
            {"no_db": True, "task_ids": ["total"], "logical_date": datetime(2026, 1, 31, tzinfo=UTC)},
            {"no_db": True, "task_ids": ["total"], "logical_date": "2026-01-31T00:00:00+00:00"},
            id="date-as-a-datetime",
        ),
    ],
)
def test_an_option_given_the_same_way_twice_is_taken(given, command_line):
    assert merge_run_options(given, command_line) == RUN_OPTION_DEFAULTS | command_line


def test_keyword_options_alone_are_not_held_to_the_command_lines_rules():
    given = {"include_downstream": True}

    assert merge_run_options(given, {}) == RUN_OPTION_DEFAULTS | given


def test_help_of_a_dag_file_run_as_a_script_says_the_options_are_experimental():
    assert "(Experimental)" in build_run_parser("pipeline.py").format_help()


NO_DB_OPTIONS = RUN_OPTION_DEFAULTS | {"no_db": True, "task_ids": ["total"]}


class TestNoDbOptions:
    def test_the_options_of_one_task_with_what_it_reads_and_keeps_are_taken(self):
        check_run_options(
            NO_DB_OPTIONS
            | {
                "inputs": {"double": [2, 4]},
                "run_conf": {"n": 1},
                "state_file": "state.json",
                "keep_task_state": True,
                "connections_file": "conns.yaml",
            }
        )

    def test_the_parser_reads_the_options_as_airflow_run_does(self):
        args = build_run_parser("pipeline.py").parse_args(
            ["--no-db", "--task", "total", "--input", "double=[2]", "--state-file", "s.json"]
        )

        assert options_from_args(args) == NO_DB_OPTIONS | {"inputs": {"double": [2]}, "state_file": "s.json"}

    @pytest.mark.parametrize(
        ("overrides", "match"),
        [
            pytest.param({"task_ids": None}, "give --task once", id="no-task"),
            pytest.param({"task_ids": ["a", "b"]}, "give --task once", id="two-tasks"),
            pytest.param({"task_group_ids": ["g"]}, "does not take --group", id="group"),
            pytest.param(
                {"include_upstream": True, "include_downstream": True},
                "does not take --upstream, --downstream",
                id="upstream-downstream",
            ),
            pytest.param({"run_id": "manual__1"}, "does not take --run-id", id="run-id"),
            pytest.param({"debug": True}, "does not take --debug", id="debug"),
            pytest.param({"keep_history": False}, "does not take --no-history", id="no-history"),
            pytest.param({"retries": False}, "does not take --no-retries", id="no-retries"),
            pytest.param(
                {"keep_task_state": True},
                "--keep-task-state needs --state-file",
                id="keep-state-without-file",
            ),
        ],
    )
    def test_options_that_do_not_fit_one_attempt_are_refused_by_name(self, overrides, match):
        with pytest.raises(LocalRunUsageError, match=match):
            check_run_options(NO_DB_OPTIONS | overrides)

    def test_one_map_index_of_a_mapped_task_is_taken(self):
        args = build_run_parser("pipeline.py").parse_args(["--no-db", "--task", "double[1]"])

        assert options_from_args(args)["task_ids"] == [("double", 1)]
        check_run_options(NO_DB_OPTIONS | {"task_ids": [("double", 1)]})

    def test_the_dates_of_the_run_are_read_with_their_offsets(self):
        args = build_run_parser("pipeline.py").parse_args(
            [
                "--no-db",
                "--task",
                "total",
                "--logical-date",
                "2026-01-31T00:00:00+02:00",
                "--data-interval",
                "2026-01-30/2026-01-31T12:00:00Z",
            ]
        )

        options = options_from_args(args)

        assert options["logical_date"] == "2026-01-31T00:00:00+02:00"
        assert options["data_interval"] == ("2026-01-30T00:00:00+00:00", "2026-01-31T12:00:00+00:00")
        check_run_options(options)

    def test_the_dates_may_be_given_as_python_values(self):
        start = datetime(2026, 1, 30, tzinfo=UTC)
        end = datetime(2026, 1, 31, tzinfo=UTC)

        assert parse_logical_date(end) == "2026-01-31T00:00:00+00:00"
        assert parse_data_interval((start, end)) == ("2026-01-30T00:00:00+00:00", "2026-01-31T00:00:00+00:00")

    @pytest.mark.parametrize(
        ("option", "value", "match"),
        [
            pytest.param(
                "--logical-date", "tomorrow-ish", "--logical-date is not a date and time", id="date"
            ),
            pytest.param("--data-interval", "2026-01-31", "--data-interval takes START/END", id="no-slash"),
            pytest.param("--data-interval", "/2026-01-31", "--data-interval takes START/END", id="no-start"),
            pytest.param(
                "--data-interval", "x/2026-01-31", "--data-interval is not a date and time", id="start"
            ),
            pytest.param(
                "--data-interval",
                "2026-02-01/2026-01-31",
                "--data-interval must start before it ends",
                id="order",
            ),
        ],
    )
    def test_a_date_that_is_not_one_is_refused_by_name(self, option, value, match):
        args = build_run_parser("pipeline.py").parse_args(["--no-db", "--task", "total", option, value])

        with pytest.raises(LocalRunUsageError, match=match):
            options_from_args(args)

    @pytest.mark.parametrize(
        "option",
        [
            pytest.param({"logical_date": "2026-01-31T00:00:00+00:00"}, id="logical-date"),
            pytest.param(
                {"data_interval": ("2026-01-30T00:00:00+00:00", "2026-01-31T00:00:00+00:00")}, id="interval"
            ),
        ],
    )
    def test_the_dates_are_for_a_run_without_a_database(self, option):
        with pytest.raises(LocalRunUsageError, match="--logical-date and --data-interval set the dates"):
            check_run_options(RUN_OPTION_DEFAULTS | {"task_ids": ["total"]} | option)

    def test_a_state_file_is_for_a_run_without_a_database(self):
        with pytest.raises(
            LocalRunUsageError, match="--state-file keeps the task state of a run with --no-db"
        ):
            check_run_options(RUN_OPTION_DEFAULTS | {"state_file": "state.json"})

    def test_a_script_run_with_no_db_alone_needs_a_task(self):
        with pytest.raises(LocalRunUsageError, match="give --task once"):
            merge_run_options({}, {"no_db": True})

    def test_the_script_and_run_agree_on_the_state_file_however_it_is_written(self, tmp_path, monkeypatch):
        monkeypatch.chdir(tmp_path)

        options = merge_run_options(
            {"no_db": True, "task_ids": ["total"], "state_file": "state.json"},
            {"no_db": True, "task_ids": ["total"], "state_file": "./state.json"},
        )

        assert options["state_file"] == "./state.json"
