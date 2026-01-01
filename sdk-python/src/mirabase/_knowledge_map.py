from __future__ import annotations

from typing import Any, Literal

from ._generated import types
from ._http import RequestOptions
from ._resource import Resource, one_space

# The knowledge layer: what a Space's documents say, read as a map, as items with their evidence, and as exact aggregates
# over its tables; the source dossier is on ``entries`` and ``files``. Every call is a read with no model call (a search
# by meaning through ``items(query=...)`` counts as a search). They exist only on deployments that enable the knowledge
# layer; elsewhere they are 404. All need ``knowledge:read``.


class Knowledge(Resource):
    """``mb.knowledge``: the knowledge map, knowledge items, one item with its evidence, and table aggregates."""

    def map(
        self,
        *,
        space: str | None = None,
        space_id: str | None = None,
        view: Literal["compact", "full"] | None = None,
        budget_tokens: int | None = None,
        options: RequestOptions | None = None,
    ) -> types.KnowledgeMap:
        """The knowledge map of a Space: sources, document facts, tables with their columns, what needs attention, and
        how far fact extraction has got. Counts cover only what the key can read. ``map_id`` changes when the map does."""
        space = one_space(space, space_id)
        return self._ops.knowledge_map(space_id=self._space(space), view=view, budget_tokens=budget_tokens, options=options)

    def items(
        self,
        *,
        space: str | None = None,
        space_id: str | None = None,
        type: str | None = None,
        q: str | None = None,
        query: str | None = None,
        figures: bool | None = None,
        kind: str | None = None,
        topic: str | None = None,
        sort: Literal["sources", "recent"] | None = None,
        cursor: str | None = None,
        limit: int | None = None,
        budget_tokens: int | None = None,
        options: RequestOptions | None = None,
    ) -> types.KnowledgeItemPage:
        """Knowledge items of a Space. ``type`` is ``fact`` (default), ``table``, ``attention`` or
        ``attention:<failed|duplicate|superseded|not_extracted>``; ``q`` matches words literally; ``topic`` (a ``kt_…`` id
        from the map) keeps the facts of one topic and adds each fact's readable source ``files``. With ``query`` the
        items are found by meaning: one search (charged and limited like ``mb.search``), not paged. Page a literal list
        with ``next_cursor``."""
        space = one_space(space, space_id)
        return self._ops.knowledge_items(
            space_id=self._space(space),
            type=type,
            q=q,
            query=query,
            figures=figures,
            kind=kind,
            topic=topic,
            sort=sort,
            cursor=cursor,
            limit=limit,
            budget_tokens=budget_tokens,
            options=options,
        )

    def search(self, query: str, **kwargs: Any) -> types.KnowledgeItemPage:
        """``items(query=query, ...)``: knowledge items found by meaning. Counts as a search."""
        return self.items(query=query, **kwargs)

    def get(
        self,
        item_id: str,
        *,
        view: Literal["summary", "evidence"] | None = None,
        window: int | None = None,
        budget_tokens: int | None = None,
        options: RequestOptions | None = None,
    ) -> types.KnowledgeItemDetail:
        """One knowledge item by id (``fact:…``, ``table:…``, ``attention:…``); a fact with ``view="evidence"`` lists every
        quote with its file, version and place in the text."""
        return self._ops.knowledge_get(item_id=item_id, view=view, window=window, budget_tokens=budget_tokens, options=options)

    def entities(
        self,
        *,
        space: str | None = None,
        space_id: str | None = None,
        cursor: str | None = None,
        limit: int | None = None,
        options: RequestOptions | None = None,
    ) -> types.KnowledgeEntityPage:
        """The entities a Space's facts name (people, places, products), most-named first, each with how many facts you
        can read name it. Built from what distillation already registered; an entity none of whose facts you can read is
        never listed. Page with ``next_cursor``."""
        space = one_space(space, space_id)
        return self._ops.knowledge_entities(space_id=self._space(space), cursor=cursor, limit=limit, options=options)

    def entity(
        self,
        entity_id: str,
        *,
        space: str | None = None,
        space_id: str | None = None,
        spaces: Literal["all"] | None = None,
        cursor: str | None = None,
        limit: int | None = None,
        options: RequestOptions | None = None,
    ) -> types.KnowledgeEntityDetail:
        """One entity (``ent_…``) with the facts you can read that name it, each with its quote and source. On a client
        pinned to a Space only that Space's facts; ``spaces="all"`` reads every Space the key can."""
        space = one_space(space, space_id)
        return self._ops.knowledge_entity(
            entity_id=entity_id,
            space_id=self._space_filter(space, spaces),
            cursor=cursor,
            limit=limit,
            options=options,
        )

    def aggregate(
        self,
        entry_id: str,
        body: types.KnowledgeAggregateRequest,
        *,
        space: str | None = None,
        space_id: str | None = None,
        options: RequestOptions | None = None,
    ) -> types.KnowledgeAggregateResult:
        """A sum, count, average, maximum or minimum over a whole table of a document, computed exactly without a model,
        such as ``{"op": "sum", "column": "units", "filter": [{"column": "region", "equals": ["north"]}]}``. A table that
        cannot be computed exactly raises ``table_not_computable`` (422) with the reason."""
        space = one_space(space, space_id)
        return self._ops.knowledge_aggregate(space_id=self._space(space), entry_id=entry_id, body=body, options=options)
