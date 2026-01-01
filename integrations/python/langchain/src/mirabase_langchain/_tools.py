from __future__ import annotations

import json
from collections.abc import Sequence
from typing import Any, Literal

from langchain_core.tools import StructuredTool
from mirabase import Mirabase

from ._shared import ToolName, ToolSpec, tool_specs


def _tool(spec: ToolSpec) -> StructuredTool:
    def run(**kwargs: Any) -> tuple[str, dict[str, Any]]:
        result = spec.run(kwargs)
        return json.dumps(result, ensure_ascii=False), result

    return StructuredTool.from_function(
        func=run,
        name=spec.name,
        description=spec.description,
        args_schema=spec.input_schema,
        infer_schema=False,
        response_format="content_and_artifact",
    )


def create_mirabase_tools(
    client: Mirabase,
    *,
    spaces: Sequence[str] | Literal["all"] | None = None,
    branch: str | None = None,
    read_only: bool = False,
    include: Sequence[ToolName] | None = None,
    max_read_chars: int = 20_000,
    max_results: int = 10,
) -> list[StructuredTool]:
    """The Mirabase tools as LangChain tools: search, answer, read, write and list files. Each returns JSON text for
    the model and the result object as the tool message's ``artifact``. ``branch`` sends file reads and writes to a
    branch a person reviews before merging; ``read_only`` leaves out the writing tool.

        agent = create_agent(model, tools=create_mirabase_tools(mb))
    """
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
