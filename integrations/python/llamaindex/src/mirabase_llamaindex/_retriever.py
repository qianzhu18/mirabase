from __future__ import annotations

from collections.abc import Sequence
from typing import Any, Literal

from llama_index.core.retrievers import BaseRetriever
from llama_index.core.schema import NodeWithScore, QueryBundle, TextNode
from mirabase import Mirabase

from ._shared import CONTEXT_TASK_MAX_CHARS, SEARCH_QUERY_MAX_CHARS, citation_metadata, fit

# Ids and scores help your code, not the model or the embedder.
_HIDDEN = ["citation_id", "entry_id", "version_id", "space_id", "score", "source", "source_type"]


def node_of(item: dict[str, Any]) -> NodeWithScore:
    """A search hit, context item or answer citation as a scored node, with where it came from in ``metadata``."""
    metadata = citation_metadata(item)
    node = TextNode(
        id_=f"{item['version_id']}#{item['citation_id']}",
        text=item.get("text") or "",
        metadata=metadata,
        excluded_embed_metadata_keys=[key for key in _HIDDEN if key in metadata],
        excluded_llm_metadata_keys=[key for key in _HIDDEN if key in metadata and key != "citation_id"],
    )
    return NodeWithScore(node=node, score=item.get("score"))


class MirabaseRetriever(BaseRetriever):
    """A LlamaIndex retriever over Mirabase: each node is one cited passage, with the file path, entry and version
    it came from in ``metadata``.

    ``mode="search"`` (default) returns the best ``similarity_top_k`` passages by meaning; ``mode="context"`` the pack
    ``mb.context`` assembles within ``budget_tokens``.
    """

    def __init__(
        self,
        client: Mirabase,
        *,
        mode: Literal["search", "context"] = "search",
        similarity_top_k: int = 8,
        path: str | None = None,
        include_memory: bool = False,
        budget_tokens: int | None = None,
        spaces: Sequence[str] | Literal["all"] | None = None,
        filter: dict[str, Any] | None = None,
        **kwargs: Any,
    ) -> None:
        super().__init__(**kwargs)
        self.client = client
        self.mode = mode
        self.similarity_top_k = similarity_top_k
        self.path = path
        self.include_memory = include_memory
        self.budget_tokens = budget_tokens
        self.spaces = spaces
        # Mirabase's retrieval filter, such as {"metadata": {"kind": "paper"}}.
        self.filter = filter

    def _retrieve(self, query_bundle: QueryBundle) -> list[NodeWithScore]:
        scope: dict[str, Any] = {} if self.spaces is None else {"spaces": self.spaces}
        if self.filter is not None:
            scope["filter"] = self.filter
        # A query longer than the service takes is cut to its end, where a long message usually asks, instead of
        # failing the query with a 422.
        if self.mode == "context":
            task = fit(query_bundle.query_str, CONTEXT_TASK_MAX_CHARS)
            pack = self.client.context(task, budget_tokens=self.budget_tokens, **scope)
            return [node_of(item) for item in pack["items"]]
        hits = self.client.search(
            fit(query_bundle.query_str, SEARCH_QUERY_MAX_CHARS),
            limit=self.similarity_top_k,
            path=self.path,
            include=["memory"] if self.include_memory else None,
            **scope,
        )
        return [node_of(hit) for hit in hits]
