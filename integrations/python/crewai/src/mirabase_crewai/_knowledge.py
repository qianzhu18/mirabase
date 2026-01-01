from __future__ import annotations

import asyncio
import hashlib
import re
from collections.abc import Sequence
from typing import Any, Literal

from crewai.knowledge.knowledge import Knowledge
from crewai.knowledge.source.base_knowledge_source import BaseKnowledgeSource
from crewai.knowledge.storage.base_knowledge_storage import BaseKnowledgeStorage
from crewai.rag.types import SearchResult
from mirabase import Mirabase, MirabaseConflictError, MirabaseNotFoundError
from pydantic import ConfigDict

from ._shared import SEARCH_QUERY_MAX_CHARS, citation_metadata, fit


def _folder(collection_name: str) -> str:
    slug = re.sub(r"[^A-Za-z0-9._-]+", "-", collection_name).strip("-") or "default"
    return f"/crewai/knowledge/{slug}"


class MirabaseKnowledgeStorage(BaseKnowledgeStorage):
    """CrewAI knowledge backed by Mirabase. ``search`` searches what the client can read (or ``path``, or
    ``spaces``) and returns cited passages, with the file path and version in each result's ``metadata``. No local
    vector store and no embedder of your own are involved.

    ``save`` (what CrewAI knowledge sources call with their chunks) writes each chunk as a file under
    ``/crewai/knowledge/<collection>/``, named by its content hash, so adding a source twice stores it once;
    ``reset`` moves that folder to the trash. Files you already have in Mirabase need no source at all.

    Mirabase's scores are not cosine similarities, so CrewAI's ``score_threshold`` is ignored unless
    ``apply_score_threshold=True``.
    """

    model_config = ConfigDict(arbitrary_types_allowed=True)

    client: Mirabase
    folder: str
    path: str | None = None
    spaces: Sequence[str] | Literal["all"] | None = None
    include_memory: bool = False
    apply_score_threshold: bool = False

    def __init__(
        self,
        client: Mirabase,
        *,
        collection_name: str = "default",
        path: str | None = None,
        spaces: Sequence[str] | Literal["all"] | None = None,
        include_memory: bool = False,
        apply_score_threshold: bool = False,
    ) -> None:
        super().__init__(
            client=client,
            folder=_folder(collection_name),
            path=path,
            spaces=spaces,
            include_memory=include_memory,
            apply_score_threshold=apply_score_threshold,
        )

    def search(
        self,
        query: list[str],
        limit: int = 5,
        metadata_filter: dict[str, Any] | None = None,
        score_threshold: float = 0.6,
    ) -> list[SearchResult]:
        scope: dict[str, Any] = {} if self.spaces is None else {"spaces": self.spaces}
        if metadata_filter:
            scope["filter"] = {"metadata": metadata_filter}
        results: list[SearchResult] = []
        seen: set[str] = set()
        for text in query:
            hits = self.client.search(
                # A query longer than the service takes is cut to its end, not refused.
                fit(text, SEARCH_QUERY_MAX_CHARS),
                limit=limit,
                path=self.path,
                include=["memory"] if self.include_memory else None,
                **scope,
            )
            for hit in hits:
                key = f"{hit['version_id']}#{hit['citation_id']}"
                score = float(hit.get("score") or 0.0)
                if key in seen or (self.apply_score_threshold and score < score_threshold):
                    continue
                seen.add(key)
                results.append(
                    {"id": key, "content": hit.get("text") or "", "metadata": citation_metadata(hit), "score": score}
                )
        results.sort(key=lambda result: result["score"], reverse=True)
        return results[:limit]

    async def asearch(
        self,
        query: list[str],
        limit: int = 5,
        metadata_filter: dict[str, Any] | None = None,
        score_threshold: float = 0.6,
    ) -> list[SearchResult]:
        return await asyncio.to_thread(self.search, query, limit, metadata_filter, score_threshold)

    def save(self, documents: list[str]) -> None:
        for document in documents:
            if not document.strip():
                continue
            digest = hashlib.sha256(document.encode("utf-8")).hexdigest()[:24]
            try:
                self.client.files.write(
                    f"{self.folder}/{digest}.md", document, content_type="text/markdown", create_only=True
                )
            except MirabaseConflictError:
                pass  # The same chunk is already there.

    async def asave(self, documents: list[str]) -> None:
        await asyncio.to_thread(self.save, documents)

    def reset(self) -> None:
        try:
            self.client.tree.delete(self.folder, recursive=True)
        except MirabaseNotFoundError:
            pass

    async def areset(self) -> None:
        await asyncio.to_thread(self.reset)


def mirabase_knowledge(
    client: Mirabase,
    *,
    sources: list[BaseKnowledgeSource] | None = None,
    collection_name: str = "mirabase",
    path: str | None = None,
    spaces: Sequence[str] | Literal["all"] | None = None,
    include_memory: bool = False,
) -> Knowledge:
    """A CrewAI ``Knowledge`` searched in Mirabase, for ``Agent(knowledge=...)`` or ``Crew(knowledge=...)``.
    ``sources`` are stored in Mirabase first (see :class:`MirabaseKnowledgeStorage`)."""
    storage = MirabaseKnowledgeStorage(
        client, collection_name=collection_name, path=path, spaces=spaces, include_memory=include_memory
    )
    knowledge = Knowledge(collection_name=collection_name, sources=sources or [], storage=storage)
    if sources:
        knowledge.add_sources()
    return knowledge
