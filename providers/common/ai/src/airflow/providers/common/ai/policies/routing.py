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
"""The configuration for letting a decision model pick which connection runs an agent."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import ClassVar

from airflow.providers.common.ai.policies.decision import check_bar

__all__ = ["ModelOption", "ModelRouting"]


@dataclass
class ModelOption:
    """
    One connection the decision model may pick, and what picking it means.

    .. note::

        Experimental: this can change or be removed in a minor release of this provider.
        See :ref:`howto/stability`.

    :param llm_conn_id: Connection the agent runs on when this option is picked. Its own
        ``model`` and ``fallback_conn_ids`` extras apply. Supports Jinja templating.
    :param description: Which tasks this option is for. The decision model reads it next to the
        option's name. Supports Jinja templating.
    """

    llm_conn_id: str
    description: str

    template_fields: ClassVar[Sequence[str]] = ("llm_conn_id", "description")

    def __post_init__(self) -> None:
        for name in self.template_fields:
            value = getattr(self, name)
            if not isinstance(value, str) or not value:
                raise ValueError(f"ModelOption.{name} must be a non-empty string, got {value!r}.")


@dataclass
class ModelRouting:
    """
    Let a decision model pick which connection runs an agent, once per run.

    The operator's own ``llm_conn_id``, ``model_id`` and ``fallback_conn_ids`` are the default,
    used when the decision model is unsure or fails.

    .. note::

        Experimental: this can change or be removed in a minor release of this provider.
        See :ref:`howto/stability`.

    :param llm_conn_id: Connection of the decision model that picks. Supports Jinja templating.
    :param options: Two or more options, keyed by the name the decision model picks. The model
        sees the names and descriptions, never the connection IDs.
    :param min_confidence: The confidence, from 0 to 1, the pick needs for the agent to run on
        it. A model that reports none counts as under the bar.
    """

    llm_conn_id: str
    options: Mapping[str, ModelOption]
    min_confidence: float

    template_fields: ClassVar[Sequence[str]] = ("llm_conn_id", "options")

    def __post_init__(self) -> None:
        if not isinstance(self.options, Mapping):
            raise TypeError(f"ModelRouting.options must be a mapping, got {type(self.options).__name__}.")
        if len(self.options) < 2:
            raise ValueError("ModelRouting.options needs at least two options to pick from.")
        for name, option in self.options.items():
            if not isinstance(name, str) or not name:
                raise ValueError(f"ModelRouting option names must be non-empty strings, got {name!r}.")
            if not isinstance(option, ModelOption):
                raise TypeError(
                    f"ModelRouting option {name!r} must be a ModelOption, got {type(option).__name__}."
                )
        self.options = dict(self.options)
        self.min_confidence = check_bar(self.min_confidence, "ModelRouting.min_confidence")
