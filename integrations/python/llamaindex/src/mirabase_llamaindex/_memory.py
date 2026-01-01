from __future__ import annotations

import asyncio
import logging
import re
import time
import uuid
from collections.abc import Sequence
from typing import Any, Literal

from llama_index.core.base.llms.types import ChatMessage, MessageRole
from llama_index.core.memory.memory import BaseMemoryBlock
from mirabase import Mirabase, RequestOptions
from pydantic import Field, PrivateAttr

from ._shared import CONTEXT_TASK_MAX_CHARS, fit

_log = logging.getLogger("mirabase_llamaindex")

# `<` and the two lookalikes a model reads as one: fullwidth `＜` and small `﹤`.
_ANGLE = re.compile("[<＜﹤]")
_ROLES = {
    MessageRole.USER: "user",
    MessageRole.ASSISTANT: "assistant",
    MessageRole.CHATBOT: "assistant",
    MessageRole.MODEL: "assistant",
    MessageRole.SYSTEM: "system",
    MessageRole.DEVELOPER: "system",
    MessageRole.TOOL: "tool",
}
_PAUSE_AFTER_FAILURES = 3
_PAUSE_SECONDS = 30.0


def context_block(pack: dict[str, Any]) -> str:
    """The pack as a ``<mirabase_context>`` block, or ``""`` when it found nothing. Every ``<`` inside is written as
    ``&lt;``, so stored content cannot close the block (the SDK's ``wrap_openai`` does the same)."""
    items = pack.get("items") or []
    sections = [
        *((pack.get("memory_view") or {}).get("sections") or []),
        *((pack.get("memory_for_task") or {}).get("sections") or []),
    ]
    text = ((pack.get("rendered") or {}).get("text") or "").strip()
    if (not items and not sections) or not text:
        return ""
    return f"<mirabase_context>\n{_ANGLE.sub('&lt;', text)}\n</mirabase_context>"


class MirabaseMemoryBlock(BaseMemoryBlock[str]):
    """Long-term memory for LlamaIndex's ``Memory`` on Mirabase.

    ``aget`` asks Mirabase for the context of the latest message (files, knowledge and distilled memories, within
    ``budget_tokens``) and returns it as a ``<mirabase_context>`` block. ``aput`` stores the messages ``Memory`` flushes
    out of its short-term buffer as one Mirabase conversation, from which Mirabase distills memories; the session id is
    ``Memory``'s own. A failed or slow read returns no context and a failed write is logged: memory never breaks the
    agent. Three failed reads in a row pause reading for 30 seconds.

    Pin the client to a Space (``mb.space(id)`` or ``mb.space_for(user_id)``) to keep users apart.
    """

    name: str = Field(default="mirabase_memory", description="The name of the memory block.")
    description: str | None = Field(default="What Mirabase knows that bears on the conversation.")
    budget_tokens: int | None = Field(default=None, description="Size of the context pack, 500 to 16000 tokens.")
    spaces: Sequence[str] | Literal["all"] | None = Field(
        default=None, description="Read context from these Spaces instead of the client's own."
    )
    recall_timeout: float = Field(
        default=3.0, description="Seconds a read may take before the turn goes on without it."
    )
    recent_messages: int = Field(default=1, description="How many of the latest messages make up the query.")
    redact_secrets: bool = Field(default=True, description="Replace what looks like a credential before storing.")
    memory_instructions: str | None = Field(default=None, description="What to remember from these conversations.")
    session_id: str = Field(default_factory=lambda: f"session-{uuid.uuid4()}")

    # Private, so that printing or serialising the block never shows the client.
    _client: Mirabase = PrivateAttr()
    _failures: int = PrivateAttr(default=0)
    _paused_until: float = PrivateAttr(default=0.0)

    def __init__(self, client: Mirabase, **data: Any) -> None:
        super().__init__(**data)
        self._client = client

    async def _aget(self, messages: list[ChatMessage] | None = None, **block_kwargs: Any) -> str:
        recent = [m for m in (messages or []) if m.role != MessageRole.SYSTEM][-max(1, self.recent_messages) :]
        task = fit("\n".join(m.content or "" for m in recent), CONTEXT_TASK_MAX_CHARS)
        if not task or time.monotonic() < self._paused_until:
            return ""
        request: dict[str, Any] = {
            "render": "text",
            "options": RequestOptions(timeout=self.recall_timeout, max_retries=0),
        }
        if self.budget_tokens is not None:
            request["budget_tokens"] = self.budget_tokens
        if self.spaces is not None:
            request["spaces"] = self.spaces
        try:
            pack = await asyncio.to_thread(self._client.context, task, **request)
        except Exception as error:  # noqa: BLE001 - a failed read means no context, never a failed turn
            self._failures += 1
            if self._failures >= _PAUSE_AFTER_FAILURES:
                self._failures = 0
                self._paused_until = time.monotonic() + _PAUSE_SECONDS
            _log.warning("Mirabase context read failed; going on without it: %s", error)
            return ""
        self._failures = 0
        return context_block(pack)

    async def _aput(self, messages: list[ChatMessage]) -> None:
        batch = [
            {"role": _ROLES[m.role], "content": m.content}
            for m in messages
            if m.role in _ROLES and m.content and m.content.strip()
        ]
        if not any(message["role"] in ("user", "assistant") for message in batch):
            return
        session_id = next(
            (
                m.additional_kwargs["session_id"]
                for m in messages
                if isinstance(m.additional_kwargs.get("session_id"), str)
            ),
            self.session_id,
        )
        try:
            await asyncio.to_thread(
                self._client.conversations.add,
                batch,
                session_id=session_id,
                redact_secrets=self.redact_secrets,
                memory_instructions=self.memory_instructions,
            )
        except Exception as error:  # noqa: BLE001 - a failed write is reported, never raised into the agent
            _log.warning("Mirabase could not store %d messages: %s", len(batch), error)
