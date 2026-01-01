from __future__ import annotations

import asyncio
from typing import Any

from agents.items import TResponseInputItem
from agents.memory import SessionABC
from mirabase import Mirabase

from ._shared import DEFAULT_MAX_BATCHES, ConversationStore, Role, SkippedBatch, StoredMessage, is_blank


def _text_of(content: Any) -> str:
    if isinstance(content, str):
        return content
    if not isinstance(content, list):
        return ""
    return "".join(
        part.get("text") or ""
        for part in content
        if isinstance(part, dict) and part.get("type") in ("input_text", "output_text", "text")
    )


def _messages_of(items: list[TResponseInputItem]) -> list[tuple[Role, str]]:
    """The text messages of a turn; tool calls, their results and reasoning are not stored."""
    out: list[tuple[Role, str]] = []
    for item in items:
        item = dict(item)  # type: ignore[arg-type]
        if item.get("type") not in (None, "message"):
            continue
        role = item.get("role")
        if role == "developer":
            role = "system"
        if role not in ("user", "assistant", "system"):
            continue
        content = _text_of(item.get("content"))
        if not is_blank(content):
            out.append((role, content))
    return out


def _item_of(message: StoredMessage) -> TResponseInputItem:
    if message.role == "assistant":
        return {  # type: ignore[return-value]
            "type": "message",
            "role": "assistant",
            "status": "completed",
            "content": [{"type": "output_text", "text": message.content, "annotations": []}],
        }
    role = "system" if message.role == "system" else "user"
    return {"role": role, "content": message.content}  # type: ignore[return-value]


class MirabaseSession(SessionABC):
    """Session memory for the OpenAI Agents SDK, kept as a Mirabase conversation: each run's new messages are
    stored as one batch (searchable at once, and Mirabase distills memories from it), and the next run starts from
    them.

    Kept: user, assistant and system text. Not kept: tool calls and their results, reasoning, images. The next run
    sees what was said, not how tools were used, which also keeps a replayed history valid. A new session object
    reads the most recent ``max_batches`` turns (20 by default), not the whole session: reading costs one request per
    turn, and each counts against the key's rate limit. ``skipped`` lists the turns the last read left out, and why.
    Give each end user a Space: ``MirabaseSession(mb.space_for(user_id), "chat-1")``.
    """

    session_settings = None

    def __init__(
        self,
        client: Mirabase,
        session_id: str,
        *,
        redact_secrets: bool = True,
        memory_exclude: bool | None = None,
        memory_instructions: str | None = None,
        max_batches: int = DEFAULT_MAX_BATCHES,
    ) -> None:
        self._store = ConversationStore(
            client,
            session_id,
            redact_secrets=redact_secrets,
            memory_exclude=memory_exclude,
            memory_instructions=memory_instructions,
            max_batches=max_batches,
        )
        # The id the session is stored under: the one given, without white space at its ends.
        self.session_id = self._store.session_id
        self._cache: list[StoredMessage] | None = None
        # Messages not stored yet: a user message waits for the reply it gets, so a turn is stored as one batch.
        self._pending: list[tuple[Role, str]] = []
        self._lock = asyncio.Lock()

    @property
    def skipped(self) -> list[SkippedBatch]:
        """The stored turns the last read left out, and why: ``no_mark`` (written by other code, such as
        ``mb.conversations.add`` called directly) or ``mark_mismatch`` (its text no longer parses as recorded)."""
        return list(self._store.skipped)

    async def _loaded(self) -> list[StoredMessage]:
        if self._cache is None:
            self._cache = await asyncio.to_thread(self._store.messages)
        return self._cache

    async def get_items(self, limit: int | None = None) -> list[TResponseInputItem]:
        async with self._lock:
            messages = await self._loaded()
            kept = messages if limit is None or limit <= 0 else messages[-limit:]
            return [_item_of(message) for message in kept]

    async def add_items(self, items: list[TResponseInputItem]) -> None:
        """Stores a turn as one batch. The runner adds the input and the reply in separate calls, so messages
        without an assistant reply wait for it (they are part of ``get_items`` meanwhile)."""
        messages = _messages_of(items)
        async with self._lock:
            await self._loaded()
            self._pending.extend(messages)
            if not any(role == "assistant" for role, _ in messages):
                self._cache.extend(StoredMessage(role, content) for role, content in messages)  # type: ignore[union-attr]
                return
            batch, self._pending = self._pending, []
            entry_id = await asyncio.to_thread(self._store.add, batch)
            cache = [m for m in self._cache or [] if m.entry_id is not None]
            cache.extend(StoredMessage(role, content, entry_id) for role, content in batch)
            self._cache = cache

    async def pop_item(self) -> TResponseInputItem | None:
        """Removes the last message. A stored batch cannot lose one message, so the batch is moved to the trash and
        the rest of it stored again as a new batch."""
        async with self._lock:
            messages = await self._loaded()
            if not messages:
                return None
            last = messages.pop()
            if last.entry_id is None and self._pending:
                self._pending.pop()
            elif last.entry_id is not None:
                rest = [message for message in messages if message.entry_id == last.entry_id]
                await asyncio.to_thread(self._store.client.entries.delete, last.entry_id)
                entry_id = await asyncio.to_thread(self._store.add, [(m.role, m.content) for m in rest])
                self._cache = [
                    StoredMessage(m.role, m.content, entry_id) if m.entry_id == last.entry_id else m for m in messages
                ]
            return _item_of(last)

    async def clear_session(self) -> None:
        """Moves the session's batches to the trash; ``mb.entries.restore`` brings them back."""
        async with self._lock:
            await asyncio.to_thread(self._store.clear)
            self._cache = []
            self._pending = []
