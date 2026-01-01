"""Everything that differs between the two model APIs: finding the opening message of a turn in a request, placing
context in a request, and reading text from replies and stream events. The memory layer in `_llm.py` knows no provider's
fields."""

from __future__ import annotations

import hashlib
import re
from dataclasses import dataclass
from typing import Any, Callable, Mapping, Sequence


def get(value: Any, key: str) -> Any:
    """Read `key` from a message or reply, which may be a dict or a provider SDK object (callers put the previous reply
    object straight back into messages)."""
    if isinstance(value, Mapping):
        return value.get(key)
    return getattr(value, key, None)


def sequence(value: Any) -> list[Any]:
    return list(value) if isinstance(value, (list, tuple)) else []


def _text_of(content: Any) -> str:
    if isinstance(content, str):
        return content
    return "\n".join(
        text for part in sequence(content) if get(part, "type") == "text" and isinstance(text := get(part, "text"), str)
    )


def _fingerprint(text: str) -> str:
    """A short fingerprint of a text. Turns are identified by it rather than by the text: a long document pasted by the
    user should not be kept a second time in the wrapper."""
    return f"{len(text)}.{hashlib.blake2b(text.encode('utf-8', 'surrogatepass'), digest_size=8).hexdigest()}"


@dataclass(frozen=True)
class Turn:
    """The opening message of the user's turn, and whether other messages (tool results, intermediate assistant replies)
    already follow it."""

    # None when the opening message has no text (an image only) or there is no user message.
    user_text: str | None
    # True when this call continues a turn: messages follow the opening user message.
    continued: bool
    # Tells this turn from the others of its conversation: where the opening message sits and what it says.
    # Text alone cannot tell apart two consecutive turns that both say "ok": the second turn's tool loop would be taken
    # for a continuation of the first.
    id: str


NO_TURN = Turn(None, False, "")


def _turn_at(messages: list[Any], index: int) -> Turn:
    text = _text_of(get(messages[index], "content")).strip()
    return Turn(text or None, index < len(messages) - 1, f"{index}:{_fingerprint(text)}")


class Provider:
    def turn(self, request: dict[str, Any]) -> Turn:
        raise NotImplementedError

    def inject(self, request: dict[str, Any], context: str) -> dict[str, Any]:
        raise NotImplementedError

    def reply_text(self, response: Any) -> str:
        raise NotImplementedError

    def deltas(self) -> Callable[[Any], str]:
        """A reader for one pass over a stream: the text an event adds, or ""."""
        raise NotImplementedError


class OpenAIChat(Provider):
    def turn(self, request: dict[str, Any]) -> Turn:
        messages = sequence(request.get("messages"))
        for index in range(len(messages) - 1, -1, -1):
            if get(messages[index], "role") == "user":
                return _turn_at(messages, index)
        return NO_TURN

    def inject(self, request: dict[str, Any], context: str) -> dict[str, Any]:
        if not isinstance(request.get("messages"), (list, tuple)):
            return request
        messages = list(request["messages"])
        at = 0
        while at < len(messages) and get(messages[at], "role") in ("system", "developer"):
            at += 1
        # Reasoning models use `developer` in place of `system`; follow whichever the request already uses and never mix
        # the two.
        role = "developer" if at > 0 and get(messages[at - 1], "role") == "developer" else "system"
        messages.insert(at, {"role": role, "content": context})
        return {**request, "messages": messages}

    def reply_text(self, response: Any) -> str:
        choices = sequence(get(response, "choices"))
        content = get(get(choices[0], "message"), "content") if choices else None
        return content if isinstance(content, str) else ""

    def deltas(self) -> Callable[[Any], str]:
        def read(chunk: Any) -> str:
            # The final chunk that carries usage has empty `choices`; with `n > 1` only the first choice is recorded.
            for choice in sequence(get(chunk, "choices")):
                if get(choice, "index") not in (None, 0):
                    continue
                content = get(get(choice, "delta"), "content")
                return content if isinstance(content, str) else ""
            return ""

        return read


class AnthropicMessages(Provider):
    def turn(self, request: dict[str, Any]) -> Turn:
        messages = sequence(request.get("messages"))
        for index in range(len(messages) - 1, -1, -1):
            if get(messages[index], "role") != "user":
                continue
            # Tool results are `user` messages too: one made only of `tool_result` blocks is not the opening message, so
            # keep looking back.
            blocks = sequence(get(messages[index], "content"))
            if blocks and all(get(block, "type") == "tool_result" for block in blocks):
                continue
            return _turn_at(messages, index)
        return NO_TURN

    def inject(self, request: dict[str, Any], context: str) -> dict[str, Any]:
        system = request.get("system")
        if isinstance(system, str) and system:
            return {**request, "system": f"{system}\n\n{context}"}
        # Append after the last block so the caller's cache breakpoints on its own blocks are unaffected.
        if isinstance(system, (list, tuple)):
            return {**request, "system": [*system, {"type": "text", "text": context}]}
        # None, an empty string, or the SDK's "not given" sentinel (all falsy). Anything else unrecognised is left
        # alone.
        return {**request, "system": context} if not system else request

    def reply_text(self, response: Any) -> str:
        text = ""
        apart = False
        for block in sequence(get(response, "content")):
            kind = get(block, "type")
            piece = get(block, "text")
            if kind == "text" and isinstance(piece, str):
                # A reply with citations is split into adjacent blocks, joined directly; only texts separated by a tool
                # call get a newline.
                text += f"\n{piece}" if apart and text else piece
                apart = False
            elif kind not in ("thinking", "redacted_thinking"):
                apart = True
        return text

    def deltas(self) -> Callable[[Any], str]:
        last: list[Any] = []

        def read(event: Any) -> str:
            delta = get(event, "delta")
            if get(event, "type") != "content_block_delta" or get(delta, "type") != "text_delta":
                return ""
            piece = get(delta, "text")
            if not isinstance(piece, str):
                return ""
            index = get(event, "index")
            apart = bool(last) and isinstance(index, int) and isinstance(last[0], int) and index > last[0] + 1
            last[:] = [index]
            return f"\n{piece}" if apart else piece

        return read


# The spaces before a mark are removed with it ("Friday [c1]." becomes "Friday."); nothing else changes.
# The spaces are matched from the start of a whitespace run (``(?<![ \t])``): otherwise a long run with no mark after it
# is rescanned to its end from every position, which is quadratic.
_MARKS = re.compile(r"(?<![ \t])[ \t]*(?<![\w\]])((?:\[\s*c\d+(?:\s*[,;]\s*c\d+)*\s*\])+)")
_MARK_ID = re.compile(r"c\d+")


def without_citation_marks(text: str, citation_ids: Sequence[str]) -> str:
    """Remove the pack's citation marks (``[c1]``, ``[c1, c2]``) from text that is about to be stored.

    The first line of the context asks the model to cite with ``[c1]``, so replies carry these marks. A mark means
    something only within its pack: when the stored text is retrieved later, its ``[c1]`` would collide with the
    ``[c1]`` of the new pack. Only marks that exist in this pack are removed, and one that directly follows a letter or
    digit (``row[c1]``) is left alone."""
    if not citation_ids:
        return text
    known = set(citation_ids)
    return _MARKS.sub(lambda match: "" if all(mark in known for mark in _MARK_ID.findall(match.group(1))) else match.group(0), text)
