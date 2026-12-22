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
Example Dag demonstrating model routing: a decision model picks which connection runs an agent.

Prerequisites:
  - Connection ``decision_default`` with ``conn_type='pydanticai'``, ``password=<API key>`` and
    ``extra='{"model": "typesafe:jev-1.13.0"}'`` (needs
    ``pip install apache-airflow-providers-common-ai[typesafe]``)
  - Connections ``cheap_model`` and ``strong_model`` with ``conn_type='pydanticai'``,
    ``password=<API key>`` and a text model in ``extra``
"""

from __future__ import annotations

from airflow.providers.common.ai.operators.agent import AgentOperator, ModelOption, ModelRouting
from airflow.providers.common.compat.sdk import dag


# [START howto_agent_model_routing]
@dag(catchup=False, tags=["example", "agent", "llm"])
def example_agent_model_routing():
    AgentOperator(
        task_id="triage",
        prompt="Why did last night's sales load finish with fewer rows than usual?",
        llm_conn_id="strong_model",  # the default when the pick is unsure or fails
        model_routing=ModelRouting(
            llm_conn_id="decision_default",  # the decision model that picks
            options={
                "simple": ModelOption(
                    llm_conn_id="cheap_model", description="A lookup or a one-step answer."
                ),
                "complex": ModelOption(
                    llm_conn_id="strong_model", description="Several systems, or an unclear cause."
                ),
            },
            min_confidence=0.7,
        ),
    )


# [END howto_agent_model_routing]


example_agent_model_routing()
