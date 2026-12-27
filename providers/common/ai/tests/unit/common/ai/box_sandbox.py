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
"""A workspace capability that creates a sandbox in memory, and tools that keep files in it."""

from __future__ import annotations

from collections.abc import Callable
from typing import TYPE_CHECKING, Any

# RunContext is a runtime import: pydantic-ai resolves a tool's type hints when it builds its schema.
from pydantic_ai import RunContext  # noqa: TC002
from pydantic_ai.capabilities import AbstractCapability
from pydantic_ai.messages import (
    ModelMessage,
    ModelRequest,
    ModelResponse,
    TextPart,
    ToolCallPart,
    UserPromptPart,
)
from pydantic_ai.toolsets import FunctionToolset
from pydantic_ai.workspaces import WorkspaceBackend, WorkspaceRef, WorkspaceUnavailableError

if TYPE_CHECKING:
    from pydantic_ai.models.function import AgentInfo


class Box(WorkspaceBackend):
    """A sandbox in memory, created on its first use as the pydantic-ai-harness ones are."""

    def __init__(
        self, boxes: dict[str, list[str]], ref: WorkspaceRef | None, failures: list[Exception] | None = None
    ) -> None:
        self._boxes = boxes
        self._ref = ref
        # Raised, one per attempt to create a box or attach to one.
        self._failures = failures if failures is not None else []

    @property
    def ref(self) -> WorkspaceRef | None:
        return self._ref

    async def working_dir(self) -> str:
        if self._failures:
            raise self._failures.pop(0)
        if self._ref is None:
            self._ref = WorkspaceRef(provider="box", id=f"box-{len(self._boxes) + 1}")
            self._boxes[self._ref.id] = []
        elif self._ref.id not in self._boxes:
            # Attaching reaches the sandbox, as DockerContainer does by starting the container.
            raise WorkspaceUnavailableError(f"box {self._ref.id} is gone")
        return "/workspace"


class BoxSandbox(AbstractCapability[Any]):
    """Supplies a new ``Box`` to a run without a ref, and the box a ref names to a run with one."""

    def __init__(self, boxes: dict[str, list[str]], failures: list[Exception] | None = None) -> None:
        self.boxes = boxes
        self.failures = failures

    def get_workspace(self, ctx: RunContext[Any], *, ref: WorkspaceRef | None) -> Box:
        return Box(self.boxes, ref, self.failures)


def build_box_history(box: str) -> list[ModelMessage]:
    """Build the messages of an earlier turn that ran in the sandbox ``box``."""
    return [
        ModelRequest(parts=[UserPromptPart("hi")]),
        ModelResponse(parts=[TextPart("ok")], workspace_ref=WorkspaceRef(provider="box", id=box)),
    ]


def box_tools(boxes: dict[str, list[str]]) -> FunctionToolset:
    async def get_files(ctx: RunContext) -> list[str]:
        await ctx.workspace.working_dir()
        ref = ctx.workspace.ref
        assert ref is not None
        if ref.id not in boxes:
            raise WorkspaceUnavailableError(f"box {ref.id} is gone")
        return boxes[ref.id]

    async def save(ctx: RunContext, name: str) -> str:
        files = await get_files(ctx)
        files.append(name)
        return "saved"

    async def list_files(ctx: RunContext) -> list[str]:
        return await get_files(ctx)

    return FunctionToolset(tools=[save, list_files], id="box")


def save_then_list_files(
    fail_after_save: list[bool],
) -> Callable[[list[ModelMessage], AgentInfo], ModelResponse]:
    """
    Write ``report.md``, then list the files and answer with them.

    The request after the write fails once while ``fail_after_save[0]`` is true.
    """

    def model_fn(messages: list[ModelMessage], info: AgentInfo) -> ModelResponse:
        match sum(isinstance(m, ModelResponse) for m in messages):
            case 0:
                return ModelResponse(parts=[ToolCallPart("save", {"name": "report.md"})])
            case 1 if fail_after_save[0]:
                fail_after_save[0] = False
                raise RuntimeError("transient model failure")
            case 1:
                return ModelResponse(parts=[ToolCallPart("list_files", {})])
        return ModelResponse(parts=[TextPart(str(getattr(messages[-1].parts[-1], "content", "")))])

    return model_fn
