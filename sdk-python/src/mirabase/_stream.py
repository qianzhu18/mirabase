from __future__ import annotations

import http.client
import json
import re
from collections import deque
from typing import Any, Callable, Iterator, Mapping

from ._errors import MirabaseConfigError, MirabaseConnectionError
from ._generated import types
from ._http import RawResponse, error_from_body

_LINE_END = re.compile(rb"[\r\n]")


class SSEParser:
    """Server-sent events from bytes that arrive in any pieces. ``feed`` returns the events its bytes
    completed, each ``(name, data)``. Comment lines (``:``) and the ``id`` and ``retry`` fields are dropped."""

    def __init__(self) -> None:
        self._buffer = b""
        self._name: str | None = None
        self._data: list[str] = []

    def feed(self, chunk: bytes) -> list[tuple[str, str]]:
        events: list[tuple[str, str]] = []
        buffer = self._buffer + chunk
        start = 0
        while True:
            found = _LINE_END.search(buffer, start)
            end = -1 if found is None else found.start()
            # A lone trailing \r may be the first half of \r\n; wait for the next chunk before splitting.
            if end < 0 or (buffer[end] == 0x0D and end == len(buffer) - 1):
                break
            # Decode only complete lines: the bytes of one character can arrive in two chunks.
            line = buffer[start:end].decode("utf-8", "replace")
            start = end + (2 if buffer[end : end + 2] == b"\r\n" else 1)
            if line == "":
                if self._name is not None or self._data:
                    events.append((self._name or "message", "\n".join(self._data)))
                self._name, self._data = None, []
                continue
            if line.startswith(":"):
                continue
            field, _, value = line.partition(":")
            value = value.removeprefix(" ")
            if field == "event":
                self._name = value
            elif field == "data":
                self._data.append(value)
        self._buffer = buffer[start:]
        return events


AnswerEvent = dict[str, Any]
"""One event of a streamed answer, told apart by ``type``: ``{"type": "start", "request_id", "pack_id",
"evidence_count", "partial", ...}``, ``{"type": "delta", "text"}``, ``{"type": "replace"}`` (the text so far
is void) and ``{"type": "final", "answer": {...}}``."""


class AnswerStream:
    """A streamed answer: iterate it for events, inside ``with`` or not.

        with mb.answer.stream("When do we ship?") as stream:
            for event in stream:
                if event["type"] == "delta":
                    print(event["text"], end="")
            print(stream.final_answer()["citations"])

    The request is sent by ``with`` or by the first step of the loop. The connection is closed when the
    stream ends, fails or is closed, so leaving the loop early needs ``with`` or ``close()``.
    """

    def __init__(self, open_response: Callable[[], RawResponse], operation: Mapping[str, Any]) -> None:
        self._open = open_response
        self._operation = operation
        self._response: RawResponse | None = None
        self._parser = SSEParser()
        self._pending: deque[tuple[str, str]] = deque()
        self._whole = False
        self._closed = False
        self._final: types.Answer | None = None
        self._text = ""

    @property
    def text(self) -> str:
        """The answer text so far. A ``replace`` event empties it and the final event sets it."""
        return self._text

    def final_answer(self) -> types.Answer:
        """Read the rest of the stream and return the answer, the same object ``mb.answer`` returns."""
        for _ in self:
            pass
        if self._final is None:
            raise MirabaseConfigError(
                "stream_closed", "The answer stream was closed before its final event.", "use_answer_stream"
            )
        return self._final

    def close(self) -> None:
        """Stop reading and close the connection. Safe to call more than once."""
        self._closed = True
        response, self._response = self._response, None
        if response is not None:
            try:
                response.close()
            except (OSError, http.client.HTTPException):
                pass

    def __enter__(self) -> "AnswerStream":
        self._start()
        return self

    def __exit__(self, *_: object) -> None:
        self.close()

    def __iter__(self) -> Iterator[AnswerEvent]:
        return self

    def __next__(self) -> AnswerEvent:
        if self._closed:
            raise StopIteration
        try:
            return self._next_event()
        except BaseException:
            self.close()
            raise

    def _start(self) -> None:
        if self._response is not None or self._closed:
            return
        response = self._open()
        if self._closed:
            # Closed from another thread while the request was on its way.
            response.close()
            return
        self._response = response
        content_type = (response.headers.get("Content-Type") or "").lower()
        self._whole = "text/event-stream" not in content_type and "json" in content_type

    def _ended(self, cause: BaseException | None = None) -> MirabaseConnectionError:
        error = MirabaseConnectionError("The answer stream ended before its final event.", self._operation["id"])
        error.__cause__ = cause
        return error

    def _read(self) -> bytes:
        response = self._response
        if response is None:
            raise StopIteration
        try:
            return response.read() if self._whole else response.read1()
        except (OSError, http.client.HTTPException, ValueError, AttributeError) as error:
            if self._closed:
                # close() from another thread pulled the connection from under this read.
                raise StopIteration from None
            raise self._ended(error) from error

    def _json(self, text: str | bytes) -> dict[str, Any]:
        try:
            parsed = json.loads(text)
        except ValueError as error:
            raise self._ended(error) from error
        if not isinstance(parsed, dict):
            raise self._ended()
        return parsed

    def _finish(self, answer: dict[str, Any]) -> AnswerEvent:
        self._final = answer  # type: ignore[assignment]
        if isinstance(answer.get("answer"), str):
            self._text = answer["answer"]
        self.close()
        return {"type": "final", "answer": answer}

    def _next_event(self) -> AnswerEvent:
        self._start()
        if self._whole:
            # The server did not stream (an intermediary that ignores stream, say): the whole response is the single
            # final event.
            return self._finish(self._json(self._read()))
        while True:
            while self._pending:
                name, raw = self._pending.popleft()
                if name not in ("start", "delta", "replace", "final", "error"):
                    continue
                data = self._json(raw or "{}")
                if name == "start":
                    return {**data, "type": "start"}
                if name == "delta":
                    text = data.get("text")
                    text = text if isinstance(text, str) else ""
                    self._text += text
                    return {"type": "delta", "text": text}
                if name == "replace":
                    self._text = ""
                    return {"type": "replace"}
                if name == "final":
                    return self._finish(data)
                envelope = data.get("error")
                status = envelope.get("status") if isinstance(envelope, dict) else None
                headers = self._response.headers if self._response is not None else None
                # An error event without a status counts as a server fault.
                raise error_from_body(status if isinstance(status, int) else 500, data, self._operation, headers)
            chunk = self._read()
            if not chunk:
                raise self._ended()
            self._pending.extend(self._parser.feed(chunk))
