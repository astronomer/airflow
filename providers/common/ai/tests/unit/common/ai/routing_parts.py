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
"""Stand-ins for the connections a ``model_routing`` task uses: a decision model and the agents' models."""

from __future__ import annotations

from collections.abc import Callable, Iterator
from contextlib import contextmanager
from typing import Any
from unittest.mock import MagicMock, patch

from pydantic_ai import Agent
from pydantic_ai.messages import ModelResponse, TextPart, ToolCallPart
from pydantic_ai.models.function import AgentInfo, FunctionModel

from airflow.providers.common.ai.hooks.pydantic_ai import PydanticAIHook
from airflow.providers.common.ai.policies.routing import ModelOption, ModelRouting
from airflow.providers.common.compat.sdk import AirflowNotFoundException

ModelFunction = Callable[[list, AgentInfo], ModelResponse]


def routing(**kwargs: Any) -> ModelRouting:
    """``simple`` runs on ``cheap_model`` and ``complex`` on ``strong_model``, picked by ``decision_model``."""
    return ModelRouting(
        **{
            "llm_conn_id": "decision_model",
            "options": {
                "simple": ModelOption(llm_conn_id="cheap_model", description="A one-step answer."),
                "complex": ModelOption(llm_conn_id="strong_model", description="Several systems."),
            },
            "min_confidence": 0.7,
            **kwargs,
        }
    )


def picks(*choices: str, confidence: float | None = 0.9) -> ModelFunction:
    """A decision model that answers with ``choices`` in turn, repeating the last one."""
    remaining = list(choices)

    def pick(messages, info: AgentInfo) -> ModelResponse:
        choice = remaining.pop(0) if len(remaining) > 1 else remaining[0]
        details = None
        if confidence is not None:
            details = {
                "confidence": {"response": confidence},
                "probabilities": {"response": {choice: confidence}},
            }
        return ModelResponse(
            parts=[ToolCallPart(info.output_tools[0].name, {"response": choice})], provider_details=details
        )

    return pick


def says(text: str) -> ModelFunction:
    """A model that answers ``text``."""

    def say(messages, info: AgentInfo) -> ModelResponse:
        return ModelResponse(parts=[TextPart(text)])

    return say


class RoutedConnections:
    """
    Stands in for ``PydanticAIHook.get_hook``: each connection runs its own ``FunctionModel``.

    A connection that was not given is missing.
    """

    def __init__(self, **models: ModelFunction):
        self.models = models
        # The connection ID of each request any model got, in order.
        self.requests: list[str] = []
        # Each hook asked for, with its ``hook_params``.
        self.hooks: list[tuple[str, dict[str, Any] | None]] = []

    def get_hook(self, conn_id: str, hook_params: dict[str, Any] | None = None) -> MagicMock:
        self.hooks.append((conn_id, hook_params))
        if conn_id not in self.models:
            raise AirflowNotFoundException(f"The conn_id `{conn_id}` isn't defined")

        def respond(messages, info: AgentInfo) -> ModelResponse:
            self.requests.append(conn_id)
            return self.models[conn_id](messages, info)

        hook = MagicMock(spec=["create_agent"])
        hook.create_agent.side_effect = lambda **kwargs: Agent(
            FunctionModel(respond, model_name=conn_id), **kwargs
        )
        return hook

    @contextmanager
    def patched(self) -> Iterator[RoutedConnections]:
        with patch.object(PydanticAIHook, "get_hook", autospec=True, side_effect=self.get_hook):
            yield self
