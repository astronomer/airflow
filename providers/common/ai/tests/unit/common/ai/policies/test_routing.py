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

import pytest

from airflow.providers.common.ai.policies.routing import ModelOption, ModelRouting

OPTION = ModelOption(llm_conn_id="cheap_model", description="A one-step answer.")


@pytest.mark.parametrize(
    ("options", "error", "match"),
    [
        pytest.param({"simple": OPTION}, ValueError, "at least two", id="one-option"),
        pytest.param({"": OPTION, "b": OPTION}, ValueError, "non-empty strings", id="empty-name"),
        pytest.param({"a": OPTION, "b": "cheap_model"}, TypeError, "must be a ModelOption", id="value-type"),
        pytest.param([OPTION, OPTION], TypeError, "must be a mapping", id="not-a-mapping"),
    ],
)
def test_options_are_validated(options, error, match):
    with pytest.raises(error, match=match):
        ModelRouting(llm_conn_id="decision_model", options=options, min_confidence=0.7)


@pytest.mark.parametrize("field", ["llm_conn_id", "description"])
def test_option_fields_must_not_be_empty(field):
    with pytest.raises(ValueError, match=f"ModelOption.{field}"):
        ModelOption(**{"llm_conn_id": "c", "description": "d", field: ""})


def test_bar_is_required_and_in_range():
    options = {"a": OPTION, "b": OPTION}
    with pytest.raises(TypeError, match="min_confidence"):
        ModelRouting(llm_conn_id="decision_model", options=options)
    with pytest.raises(ValueError, match="between 0 and 1"):
        ModelRouting(llm_conn_id="decision_model", options=options, min_confidence=1.5)
