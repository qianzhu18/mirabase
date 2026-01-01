from __future__ import annotations

import asyncio
import json
from collections.abc import Sequence
from typing import Any, Literal

from agents import FunctionTool, RunContextWrapper
from mirabase import Mirabase

from ._shared import ToolName, ToolSpec, tool_specs


def _tool(spec: ToolSpec) -> FunctionTool:
    async def invoke(_context: RunContextWrapper[Any], arguments: str) -> str:
        args = json.loads(arguments or "{}")
        # The SDK is synchronous; run the request off the event loop.
        return json.dumps(await asyncio.to_thread(spec.run, args), ensure_ascii=False)

    return FunctionTool(
        name=spec.name,
        description=spec.description,
        params_json_schema=spec.input_schema,
        on_invoke_tool=invoke,
        strict_json_schema=True,
    )


def mirabase_tools(
    client: Mirabase,
    *,
    spaces: Sequence[str] | Literal["all"] | None = None,
    branch: str | None = None,
    read_only: bool = False,
    include: Sequence[ToolName] | None = None,
    max_read_chars: int = 20_000,
    max_results: int = 10,
) -> list[FunctionTool]:
    """The Mirabase tools for an agent, with strict schemas: search, answer, read, write and list files. ``branch``
    sends file reads and writes to a branch a person reviews before merging; ``read_only`` leaves out the writing
    tool."""
    specs = tool_specs(
        client,
        spaces=spaces,
        branch=branch,
        read_only=read_only,
        include=include,
        max_read_chars=max_read_chars,
        max_results=max_results,
    )
    return [_tool(spec) for spec in specs]
