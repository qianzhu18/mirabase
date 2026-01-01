"""The two ways the memory layer waits for Mirabase: on a thread in synchronous calls, on a future in an event loop.
Both have a deadline and leave when it passes."""

from __future__ import annotations

import asyncio
import threading
from typing import Any, Callable, TypeVar, cast

from ._errors import MirabaseError

T = TypeVar("T")


def within(seconds: float, work: Callable[[], T]) -> T:
    """Run `work` within a deadline that covers the whole call, not each socket read: a stuck DNS lookup is outside the
    request's own timeout. When the deadline passes the caller leaves; the daemon thread ends when the underlying
    request times out."""
    outcome: list[tuple[bool, Any]] = []

    def run() -> None:
        try:
            outcome.append((True, work()))
        except BaseException as error:  # noqa: BLE001 - re-raised on the calling thread
            outcome.append((False, error))

    thread = threading.Thread(target=run, name="mirabase-recall", daemon=True)
    thread.start()
    thread.join(seconds)
    if not outcome:
        raise _recall_timeout(seconds)
    succeeded, value = outcome[0]
    if not succeeded:
        raise value
    return cast(T, value)


async def on_thread(work: Callable[[], T], seconds: float | None = None) -> T:
    """`within` for an event loop: the work runs on its own daemon thread and the loop keeps turning.

    `asyncio.to_thread` is not used: it is the event loop's shared pool. A stuck Mirabase request would occupy it, the
    caller's own `to_thread` calls would queue behind, and closing the loop would wait for those threads."""
    loop = asyncio.get_running_loop()
    future: asyncio.Future[tuple[bool, Any]] = loop.create_future()

    def settle(outcome: tuple[bool, Any]) -> None:
        if not future.done():
            future.set_result(outcome)

    def run() -> None:
        try:
            outcome: tuple[bool, Any] = (True, work())
        except BaseException as error:  # noqa: BLE001 - re-raised on the event loop
            outcome = (False, error)
        try:
            loop.call_soon_threadsafe(settle, outcome)
        except RuntimeError:
            # The event loop is closed: nobody is waiting for this result.
            pass

    threading.Thread(target=run, name="mirabase-memory", daemon=True).start()
    try:
        succeeded, value = await asyncio.wait_for(future, seconds)
    except asyncio.TimeoutError:
        raise _recall_timeout(seconds or 0) from None
    if not succeeded:
        raise value
    return cast(T, value)


def _recall_timeout(seconds: float) -> MirabaseError:
    return MirabaseError(
        status=0,
        code="recall_timeout",
        message=f"Reading context took longer than {seconds:g} s; the model call went out without it.",
        retryable=True,
    )
