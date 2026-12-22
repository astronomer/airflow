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

from types import SimpleNamespace

import pytest
from pydantic_ai.messages import BinaryContent, ImageUrl, ModelResponse, TextContent
from pydantic_ai.usage import RunUsage

from airflow.providers.common.ai.policies.routing import ModelOption
from airflow.providers.common.ai.utils.routing import (
    ROUTING_PROMPT_CHARS,
    build_route,
    fingerprint_route,
    is_route,
    routing_excerpt,
)
from airflow.providers.common.compat.sdk import mask_secret

from unit.common.ai.routing_parts import routing

DEFAULT = ("default_model", None, None)


@pytest.mark.enable_redact
def test_excerpt_is_cut_after_masking():
    secret = "s3cr3t-routing-password"
    mask_secret(secret)
    prompt = "x" * (ROUTING_PROMPT_CHARS - 8) + secret + " tail"

    excerpt = routing_excerpt(prompt)

    assert len(excerpt) == ROUTING_PROMPT_CHARS
    assert secret[:4] not in excerpt


def test_excerpt_describes_attachments():
    excerpt = routing_excerpt(
        [
            "Compare these.",
            BinaryContent(data=b"raw-bytes", media_type="image/png"),
            ImageUrl(url="https://user:password@example.com/a.png?token=abc"),
        ]
    )

    assert excerpt == "Compare these.\n[image/png, 9 bytes]\n[image-url: https://example.com/a.png]"


def _fingerprint(prompt="x" * 5000, default=DEFAULT, **changes) -> str:
    return fingerprint_route(routing(**changes), prompt, default=default)


def _options(simple_conn="cheap_model", simple_description="A one-step answer.", *, reverse=False):
    options = {
        "simple": ModelOption(llm_conn_id=simple_conn, description=simple_description),
        "complex": ModelOption(llm_conn_id="strong_model", description="Several systems."),
    }
    return dict(reversed(options.items())) if reverse else options


@pytest.mark.parametrize(
    "changes",
    [
        pytest.param({"prompt": "x" * 4999 + "y"}, id="text-after-the-excerpt"),
        pytest.param({"options": _options(simple_description="Other.")}, id="description"),
        pytest.param({"options": _options(simple_conn="other_model")}, id="option-connection"),
        pytest.param({"options": _options(reverse=True)}, id="order"),
        pytest.param({"min_confidence": 0.8}, id="bar"),
        pytest.param({"llm_conn_id": "other_decision_model"}, id="router-connection"),
        pytest.param({"default": ("other_model", None, None)}, id="default-connection"),
    ],
)
def test_fingerprint_changes_with(changes):
    assert _fingerprint(**changes) != _fingerprint()


def test_fingerprint_is_stable_for_equal_binary_prompts():
    def prompt():
        return ["Describe it.", BinaryContent(data=b"\x89PNG\xff", media_type="image/png")]

    assert _fingerprint(prompt()) == _fingerprint(prompt())


def test_fingerprint_of_metadata_that_is_not_json_does_not_depend_on_the_instance():
    def prompt():
        return [
            TextContent(content="Describe it.", metadata={"o": object()}),
            BinaryContent(data=b"raw", media_type="image/png", vendor_metadata={"o": object()}),
        ]

    assert _fingerprint(prompt()) == _fingerprint(prompt())


@pytest.mark.parametrize("key", ["connection", "choice", "reason", "confidence", "fingerprint"])
def test_a_record_missing_a_key_is_not_a_route(key):
    route = build_route(
        routing(), default_conn_id="default_model", fingerprint="hash", usage=RunUsage(), result=_result(0.9)
    )
    del route[key]

    assert not is_route(route)


def _result(confidence: float | None):
    details = None if confidence is None else {"confidence": {"response": confidence}}
    return SimpleNamespace(output="simple", response=ModelResponse(parts=[], provider_details=details))


@pytest.mark.parametrize(
    ("kwargs", "choice", "reason", "error"),
    [
        pytest.param({"result": _result(0.9)}, "simple", "confident", None, id="confident"),
        pytest.param({"result": _result(0.7)}, "simple", "confident", None, id="at-the-bar"),
        pytest.param({"result": _result(0.69)}, None, "below_threshold", None, id="below-the-bar"),
        pytest.param({"result": _result(None)}, None, "missing_confidence", None, id="no-confidence"),
        pytest.param({"error": TimeoutError("slow")}, None, "error", "TimeoutError", id="error"),
    ],
)
def test_build_route_reasons(kwargs, choice, reason, error):
    route = build_route(
        routing(), default_conn_id="default_model", fingerprint="hash", usage=RunUsage(), **kwargs
    )

    assert (route["choice"], route["reason"], route["error"]) == (choice, reason, error)
    assert route["connection"] == ("cheap_model" if choice else "default_model")
    assert route["proposed"] == (None if error else "simple")
    assert is_route(route)
