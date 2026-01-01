from __future__ import annotations

from collections.abc import Sequence

from langchain_core.chat_history import BaseChatMessageHistory
from langchain_core.messages import AIMessage, BaseMessage, HumanMessage, SystemMessage
from mirabase import Mirabase

from ._shared import DEFAULT_MAX_BATCHES, ConversationStore, Role, SkippedBatch, is_blank

# Tool messages are not stored: the AI message that called the tool has no text and is not kept either, and a tool
# result without its call is rejected by chat models when the history is replayed.
_ROLE_OF: dict[str, Role] = {"human": "user", "ai": "assistant", "system": "system"}


def _message_of(role: Role, content: str) -> BaseMessage:
    if role == "user":
        return HumanMessage(content)
    if role == "assistant":
        return AIMessage(content)
    return SystemMessage(content)


class MirabaseChatMessageHistory(BaseChatMessageHistory):
    """Chat history kept as a Mirabase conversation: every ``add_messages`` call is one batch, searchable at once,
    and Mirabase distills memories from it. ``messages`` returns the messages of the session's most recent
    ``max_batches`` batches (20 by default), oldest first, by role and text: reading costs one request per batch on
    every new history object, and each counts against the key's rate limit. ``skipped`` lists the batches the last
    read left out, and why.

    Kept: human, AI and system messages as text. Not kept: tool calls and their results (stored, a result without its
    call would make the replayed history invalid), images, message ids (the API has no structured read of a
    conversation yet). Only batches written by this class (or ``MirabaseSession``) are read back; see ``_shared.py``.
    Give each end user a Space: ``mb.space_for(user_id)``.
    """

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
        self._cache: list[BaseMessage] | None = None

    @property
    def session_id(self) -> str:
        return self._store.session_id

    @property
    def skipped(self) -> list[SkippedBatch]:
        """The stored batches the last read left out, and why: ``no_mark`` (written by other code, such as
        ``mb.conversations.add`` called directly) or ``mark_mismatch`` (its text no longer parses as recorded)."""
        return list(self._store.skipped)

    @property
    def messages(self) -> list[BaseMessage]:  # type: ignore[override]
        """Read from Mirabase once, then kept in step with what this instance adds."""
        if self._cache is None:
            self._cache = [_message_of(message.role, message.content) for message in self._store.messages()]
        return list(self._cache)

    def add_messages(self, messages: Sequence[BaseMessage]) -> None:
        kept: list[tuple[Role, str]] = []
        for message in messages:
            role = _ROLE_OF.get(message.type)
            if role is not None:
                kept.append((role, message.text))
        self._store.add(kept)
        if self._cache is not None:
            self._cache.extend(_message_of(role, content) for role, content in kept if not is_blank(content))

    def clear(self) -> None:
        """Moves the session's batches to the trash; ``mb.entries.restore`` brings them back."""
        self._store.clear()
        self._cache = []
