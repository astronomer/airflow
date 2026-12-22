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
"""What the decision model is shown when it picks a connection, and the record kept of its pick."""

from __future__ import annotations

import hashlib
import json
from collections.abc import Sequence
from typing import TYPE_CHECKING, Any, TypeGuard

from pydantic_core import to_jsonable_python

from airflow.providers.common.ai.utils.decision import (
    BARE_OUTPUT_FIELD,
    ModelConfidence,
    picked_key,
    review_reason,
)
from airflow.providers.common.ai.utils.logging import format_usage_for_xcom
from airflow.providers.common.ai.utils.masking import mask_secrets
from airflow.providers.common.ai.utils.prompt import describe_prompt

if TYPE_CHECKING:
    from pydantic_ai.messages import UserContent
    from pydantic_ai.usage import RunUsage

    from airflow.providers.common.ai.policies.routing import ModelRouting

MODEL_ROUTE_KEY = "__commonai_model_route__"
MODEL_ROUTE_XCOM_KEY = "model_route"
ROUTING_PROMPT_CHARS = 4000
ROUTING_INSTRUCTIONS = (
    "Pick the option whose description best fits the task in the prompt. Do not do the task."
)


def routing_excerpt(prompt: str | Sequence[UserContent]) -> str:
    """Return the start of the prompt as text, which is all of it the decision model is shown."""
    # Masked before the cut, so a secret cannot survive as a cut-off prefix.
    return mask_secrets(describe_prompt(prompt))[:ROUTING_PROMPT_CHARS]


def fingerprint_route(
    routing: ModelRouting, prompt: str | Sequence[UserContent], *, default: tuple[Any, ...]
) -> str:
    """Hash everything a pick depends on, so a retry can tell whether an earlier one still applies."""
    payload = [
        # Metadata on a prompt part can hold any object. Its str() may embed an address, which
        # would differ on every attempt, so only its type is hashed.
        to_jsonable_python(prompt, bytes_mode="base64", fallback=lambda value: type(value).__qualname__),
        routing.llm_conn_id,
        [[name, option.llm_conn_id, option.description] for name, option in routing.options.items()],
        routing.min_confidence,
        to_jsonable_python(default),
    ]
    return hashlib.sha256(json.dumps(payload, sort_keys=True).encode()).hexdigest()


def _describe_options(routing: ModelRouting) -> dict[str, dict[str, str]]:
    return {
        name: {"connection": option.llm_conn_id, "description": option.description}
        for name, option in routing.options.items()
    }


def build_unrecorded_route(routing: ModelRouting, *, default_conn_id: str) -> dict[str, Any]:
    """Build the XCom value of a resume that found no stored pick, with the keys of any other."""
    return {
        "options": _describe_options(routing),
        "choice": None,
        "connection": default_conn_id,
        "reason": "no_record",
        "error": None,
        "proposed": None,
        "confidence": None,
        "probabilities": None,
        "min_confidence": routing.min_confidence,
        "model": None,
        "usage": None,
        "reused": False,
    }


def build_route(
    routing: ModelRouting,
    *,
    default_conn_id: str,
    fingerprint: str,
    result: Any = None,
    error: Exception | None = None,
    usage: RunUsage,
) -> dict[str, Any]:
    """
    Build the record of a pick: what is stored, and pushed to XCom without ``fingerprint``.

    Give ``result`` when the decision model answered, or ``error`` when it did not.
    """
    reported = ModelConfidence.from_result(result)
    confidence = reported.confidence.get(BARE_OUTPUT_FIELD)
    proposed = None if error else picked_key(result.output)
    reason = (
        "error"
        if error
        else review_reason(require_approval=False, threshold=routing.min_confidence, confidence=confidence)
        or "confident"
    )
    choice = proposed if reason == "confident" else None
    return {
        "options": _describe_options(routing),
        "choice": choice,
        "connection": default_conn_id if choice is None else routing.options[choice].llm_conn_id,
        "reason": reason,
        "error": type(error).__name__ if error else None,
        "proposed": proposed,
        "confidence": confidence,
        "probabilities": reported.probabilities.get(BARE_OUTPUT_FIELD),
        "min_confidence": routing.min_confidence,
        "model": reported.model,
        "usage": format_usage_for_xcom(usage),
        "fingerprint": fingerprint,
    }


def is_route(entry: Any) -> TypeGuard[dict[str, Any]]:
    """Whether a stored entry is a record :func:`build_route` made."""
    return (
        isinstance(entry, dict)
        and {"choice", "confidence"} <= entry.keys()
        and all(isinstance(entry.get(key), str) for key in ("connection", "reason", "fingerprint"))
    )
