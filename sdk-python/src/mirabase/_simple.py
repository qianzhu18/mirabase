"""The short path: ``mb.remember``, ``mb.recall``, ``mb.forget``.

Each is one request to an operation that also has a full method (``memories.create``, ``conversations.add``,
``context``, ``memories.forget``); reach for those when you need an option these leave out.
"""

from __future__ import annotations

import uuid
from dataclasses import replace
from typing import TYPE_CHECKING, Any, Literal, Sequence, TypedDict

from ._generated import types
from ._http import RequestOptions
from ._resource import one_space

if TYPE_CHECKING:
    from ._client import Mirabase

_RECALL_BUDGET_TOKENS = 2500
# ``task`` is limited to 1000 characters by the service; the end of a long query says what is being asked.
_QUERY_MAX = 1000


class Remembered(TypedDict, total=False):
    """What ``remember`` stored. ``kind`` is ``"memory"`` (with ``memory``) or ``"conversation"`` (with
    ``session_id`` and ``receipt``); ``id`` is the memory's id or the conversation Entry's."""

    kind: Literal["memory", "conversation"]
    id: str
    memory: types.Memory
    session_id: str
    receipt: types.IngestReceipt


class RecallCitation(TypedDict, total=False):
    id: str
    title: str
    entry_id: str
    version_id: str
    path: str
    url: str


class Recalled(TypedDict):
    """``text`` is ready for a system prompt: the context inside ``<mirabase_context>`` tags, with every ``<`` of
    the stored content escaped so nothing in it can close the block; empty when nothing was found. ``citations``
    are the sources it cites as ``[c1]``, ``[c2]``; ``tokens`` is what the service measured ``text`` at; ``pack``
    is the whole context pack."""

    text: str
    citations: list[RecallCitation]
    tokens: int
    pack: types.ContextResponse


def remember(
    mb: "Mirabase",
    content: str | Sequence[types.ConversationMessage],
    *,
    session_id: str | None = None,
    space: str | None = None,
    space_id: str | None = None,
    kind: str | None = None,
    scope: Literal["project", "agent", "account"] = "project",
    pinned: bool | None = None,
    redact_secrets: bool = True,
    wait_for_memories: int | None = None,
    idempotency_key: str | None = None,
    options: RequestOptions | None = None,
) -> Remembered:
    space = one_space(space, space_id)
    if isinstance(content, str):
        body: dict[str, Any] = {"scope": scope, "kind": kind or "decision", "text": content}
        # Account memory is in no Space; the others default to the client's Space inside ``create``.
        if space is not None and scope != "account":
            body["space_id"] = space
        if pinned is not None:
            body["pinned"] = pinned
        if idempotency_key is not None:
            options = replace(options or RequestOptions(), idempotency_key=idempotency_key)
        memory = mb.memories.create(body, options=options)  # type: ignore[arg-type]
        return {"kind": "memory", "id": memory["id"], "memory": memory}
    session = session_id or f"remember-{uuid.uuid4()}"
    receipt = mb.conversations.add(
        list(content),
        session_id=session,
        space=space,
        redact_secrets=redact_secrets,
        wait_for_memories=wait_for_memories,
        idempotency_key=idempotency_key,
        options=options,
    )
    return {"kind": "conversation", "id": receipt["entry_id"], "session_id": session, "receipt": receipt}


def recall(
    mb: "Mirabase",
    query: str,
    *,
    space: str | None = None,
    space_id: str | None = None,
    spaces: Sequence[str] | Literal["all"] | None = None,
    budget_tokens: int | None = None,
    options: RequestOptions | None = None,
) -> Recalled:
    space = one_space(space, space_id)
    from ._llm import _context_of

    pack = mb.context(
        query[-_QUERY_MAX:],
        space=space,
        spaces=spaces,
        render="compact",
        budget_tokens=budget_tokens or _RECALL_BUDGET_TOKENS,
        options=options,
    )
    kept = _context_of(pack)
    if kept.block is None:
        return {"text": "", "citations": [], "tokens": 0, "pack": pack}
    citations: list[RecallCitation] = []
    for item in pack.get("items") or []:
        citation: RecallCitation = {
            "id": item["citation_id"],
            "title": item.get("title", ""),
            "entry_id": item["entry_id"],
            "version_id": item.get("version_id", ""),
        }
        if "path" in item:
            citation["path"] = item["path"]
        if "url" in item:
            citation["url"] = item["url"]
        citations.append(citation)
    tokens = (pack.get("rendered") or {}).get("tokens", pack.get("tokens_used", 0))
    return {"text": kept.block, "citations": citations, "tokens": tokens, "pack": pack}


def forget(mb: "Mirabase", memory_id: str, *, options: RequestOptions | None = None) -> types.MemoryForgetReceipt:
    return mb.memories.forget(memory_id, options=options)
