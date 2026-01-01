from __future__ import annotations

from collections.abc import Sequence
from typing import Any, Literal

from llama_index.core.base.response.schema import Response
from llama_index.core.query_engine import CustomQueryEngine
from mirabase import Mirabase
from pydantic import ConfigDict

from ._retriever import node_of
from ._shared import ANSWER_QUESTION_MAX_CHARS, fit


class MirabaseQueryEngine(CustomQueryEngine):
    """Answers with Mirabase's own answer model: the response text cites sources as ``[c1]``, ``source_nodes`` are
    the cited passages (path, entry and version in ``metadata``), and ``metadata["status"]`` is ``abstained`` when the
    files do not say, with the reason in ``metadata["reason"]``.

    To use your own LLM instead, pass ``MirabaseRetriever`` to ``RetrieverQueryEngine``.
    """

    model_config = ConfigDict(arbitrary_types_allowed=True)

    client: Mirabase
    spaces: Sequence[str] | Literal["all"] | None = None
    budget_tokens: int | None = None
    output_language: str | None = None
    # Mirabase's retrieval filter, such as {"metadata": {"kind": "paper"}} or {"source_types": ["file"]}.
    filter: dict[str, Any] | None = None

    def custom_query(self, query_str: str) -> Response:
        scope: dict[str, Any] = {} if self.spaces is None else {"spaces": self.spaces}
        result = self.client.answer(
            # A question longer than the service takes is cut to its end, not refused.
            fit(query_str, ANSWER_QUESTION_MAX_CHARS),
            budget_tokens=self.budget_tokens,
            output_language=self.output_language,
            filter=self.filter,  # type: ignore[arg-type]
            **scope,
        )
        metadata: dict[str, Any] = {"status": result["status"], "pack_id": result.get("pack_id")}
        if result.get("reason") is not None:
            metadata["reason"] = result["reason"]
        return Response(
            response=result["answer"],
            source_nodes=[node_of(citation) for citation in result.get("citations", [])],
            metadata=metadata,
        )
