from __future__ import annotations

import json
from collections.abc import Sequence
from typing import Any, Literal

from crewai.tools import BaseTool
from mirabase import Mirabase
from pydantic import BaseModel, Field, create_model

from ._shared import ToolName, ToolSpec, tool_specs

_TYPES: dict[str, type] = {"string": str, "integer": int, "boolean": bool}


def _args_model(spec: ToolSpec) -> type[BaseModel]:
    """The tool spec's JSON Schema, which only uses these shapes, as the Pydantic model CrewAI validates with."""
    fields: dict[str, Any] = {}
    for name, schema in spec.input_schema["properties"].items():
        types = schema["type"] if isinstance(schema["type"], list) else [schema["type"]]
        base = _TYPES[next(kind for kind in types if kind != "null")]
        description = schema.get("description")
        if "null" in types:
            fields[name] = (base | None, Field(default=None, description=description))
        else:
            fields[name] = (base, Field(description=description))
    model_name = "".join(part.capitalize() for part in spec.name.split("_")) + "Input"
    return create_model(model_name, **fields)


def _tool(spec: ToolSpec) -> BaseTool:
    class MirabaseTool(BaseTool):
        name: str = spec.name
        description: str = spec.description
        args_schema: type[BaseModel] = _args_model(spec)

        def _run(self, **kwargs: Any) -> str:
            return json.dumps(spec.run(kwargs), ensure_ascii=False)

    MirabaseTool.__name__ = MirabaseTool.__qualname__ = "".join(part.capitalize() for part in spec.name.split("_"))
    return MirabaseTool()


def mirabase_tools(
    client: Mirabase,
    *,
    spaces: Sequence[str] | Literal["all"] | None = None,
    branch: str | None = None,
    read_only: bool = False,
    include: Sequence[ToolName] | None = None,
    max_read_chars: int = 20_000,
    max_results: int = 10,
) -> list[BaseTool]:
    """The Mirabase tools for a CrewAI agent: search, answer, read, write and list files. ``branch`` sends file reads
    and writes to a branch a person reviews before merging; ``read_only`` leaves out the writing tool."""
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
