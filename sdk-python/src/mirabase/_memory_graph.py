from __future__ import annotations

from typing import Any, Literal, Sequence

from ._generated import types
from ._http import RequestOptions
from ._resource import ClientContext, Resource, one_space

# Relations between memories and the profile of a Space. Both are reads with no model call, and both exist only on
# deployments that enable them (memory linking, memory profiles); elsewhere the calls are 404.


def related_memories(
    context: ClientContext,
    memory_id: str,
    *,
    relations: Sequence[str] | None = None,
    direction: Literal["out", "in", "both"] | None = None,
    depth: int | None = None,
    limit: int | None = None,
    evidence: bool = False,
    options: RequestOptions | None = None,
) -> types.RelatedMemories:
    """The memories related to one memory: the value it replaced or was replaced by (``updates``), what was merged into
    it (``merged_from``), what rests on the same quote (``supports``). A relation holds only while both memories are
    ones you can read now. Needs ``knowledge:read``."""
    return context.ops.memory_relations_related(
        memory_id=memory_id,
        relation=None if relations is None else ",".join(relations),
        direction=direction,
        depth=depth,
        limit=limit,
        include="evidence" if evidence else None,
        options=options,
    )


def memory_graph(
    context: ClientContext,
    *,
    start: dict[str, Any],
    space: str | None = None,
    space_id: str | None = None,
    relations: Sequence[str] | None = None,
    direction: Literal["out", "in", "both"] | None = None,
    depth: int | None = None,
    max_nodes: int | None = None,
    scope: Literal["project", "agent"] | None = None,
    evidence: bool = False,
    options: RequestOptions | None = None,
) -> types.MemoryGraph:
    """Walks the relations between a Space's memories and returns the subgraph: ``nodes`` and ``edges``. ``start`` is
    ``{"memory_ids": [...]}``, ``{"entity": "Acme"}`` or ``{"query": "the move", "limit": 5}``. With ``query`` this is
    two requests: a search with ``output: "memories"`` (charged and limited like any search), then the walk from the
    memories it found. Needs ``knowledge:read``."""
    space = one_space(space, space_id)
    space_id = context.space_id(space)
    begin: dict[str, Any]
    if "query" in start:
        found = context.ops.retrieval_search(
            body={"query": start["query"], "output": "memories", "space_ids": [space_id], "limit": start.get("limit", 5)},
            options=options,
        )
        ids = list(dict.fromkeys(memory["id"] for memory in found.get("memories", [])))[:50]
        if not ids:
            return {"nodes": [], "edges": [], "truncated": False}
        begin = {"memory_ids": ids}
    elif "entity" in start:
        begin = {"entity": start["entity"]}
    else:
        begin = {"memory_ids": list(start["memory_ids"])}
    body: dict[str, Any] = {"start": begin}
    if relations is not None:
        body["relations"] = list(relations)
    if direction is not None:
        body["direction"] = direction
    if depth is not None:
        body["depth"] = depth
    if max_nodes is not None:
        body["max_nodes"] = max_nodes
    if scope is not None:
        body["scope"] = scope
    if evidence:
        body["include"] = ["evidence"]
    return context.ops.memory_relations_graph(space_id=space_id, body=body, options=options)  # type: ignore[arg-type]


class Profile(Resource):
    """The profile of a Space: its standing memories about the person, in sections. Every line is a memory:
    ``mb.memories.correct(item["id"], ...)``, ``forget`` and ``review`` change it, and
    ``mb.memories.provenance(item["id"])`` shows where it came from."""

    def get(
        self,
        *,
        space: str | None = None,
        space_id: str | None = None,
        scope: Literal["project", "agent"] | None = None,
        sections: Sequence[str] | None = None,
        max_tokens: int | None = None,
        candidates: bool = False,
        options: RequestOptions | None = None,
    ) -> types.Profile:
        """Needs ``knowledge:read``."""
        space = one_space(space, space_id)
        return self._ops.profiles_read(
            space_id=self._space(space),
            scope=scope,
            sections=None if sections is None else ",".join(sections),
            max_tokens=max_tokens,
            include="candidates" if candidates else None,
            options=options,
        )
