from __future__ import annotations

from collections.abc import Sequence
from typing import Any, Literal

from langchain_core.callbacks import CallbackManagerForRetrieverRun
from langchain_core.documents import Document
from langchain_core.retrievers import BaseRetriever
from mirabase import Mirabase
from pydantic import ConfigDict

from ._shared import CONTEXT_TASK_MAX_CHARS, SEARCH_QUERY_MAX_CHARS, citation_metadata, fit


def document_of(item: dict[str, Any]) -> Document:
    """A search hit or context item as a document: the passage, and where it came from in ``metadata``."""
    return Document(
        page_content=item.get("text") or "",
        id=f"{item['version_id']}#{item['citation_id']}",
        metadata=citation_metadata(item),
    )


class MirabaseRetriever(BaseRetriever):
    """A LangChain retriever over Mirabase: each document is one cited passage, with the file path, entry and version
    it came from in ``metadata``.

    ``mode="search"`` (default) returns the best ``k`` passages by meaning; ``mode="context"`` returns the pack
    ``mb.context`` assembles within ``budget_tokens``, files, knowledge and memory together. Pin the client to a Space
    (``mb.space(id)``) to read that Space only, or name ``spaces``.
    """

    model_config = ConfigDict(arbitrary_types_allowed=True)

    client: Mirabase
    mode: Literal["search", "context"] = "search"
    k: int = 8
    path: str | None = None
    include_memory: bool = False
    budget_tokens: int | None = None
    spaces: Sequence[str] | Literal["all"] | None = None

    def _get_relevant_documents(self, query: str, *, run_manager: CallbackManagerForRetrieverRun) -> list[Document]:
        scope: dict[str, Any] = {} if self.spaces is None else {"spaces": self.spaces}
        # A chain hands over the user's whole message as the query. One longer than the service takes is cut to its
        # end, where a long message usually asks, instead of failing the chain with a 422.
        if self.mode == "context":
            task = fit(query, CONTEXT_TASK_MAX_CHARS)
            pack = self.client.context(task, budget_tokens=self.budget_tokens, **scope)
            return [document_of(item) for item in pack["items"]]
        hits = self.client.search(
            fit(query, SEARCH_QUERY_MAX_CHARS),
            limit=self.k,
            path=self.path,
            include=["memory"] if self.include_memory else None,
            **scope,
        )
        return [document_of(hit) for hit in hits]
