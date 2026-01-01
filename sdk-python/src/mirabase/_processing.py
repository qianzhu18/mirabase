"""What became of a write: ``processing.status``, ``batch_status``, ``wait`` and ``wait_all``.

The waiting is one algorithm, written once as a generator that yields what to do next (sleep, or read some
versions), so the blocking client and ``AsyncMirabase`` drive the same steps: same schedule, same errors.
"""

from __future__ import annotations

import asyncio
import random as _random
import time
from dataclasses import dataclass, replace
from typing import Any, Awaitable, Callable, Generator, Literal, Mapping, Sequence, Union, cast

from ._errors import (
    MirabaseConfigError,
    MirabaseConnectionError,
    MirabaseError,
    MirabaseNotFoundError,
    ProcessingError,
    ProcessingTimeout,
)
from ._generated import types
from ._http import RequestOptions
from ._resource import ClientContext, Resource

# A version id, or any write receipt with ``version_id`` and, when the service included it, ``status``:
# ``files.write``, the ``write`` of a ``files.batch`` item, ``entries.ingest``, ``conversations.add``,
# ``entries.reprocess``.
ProcessingTarget = Union[str, Mapping[str, Any]]
Until = Literal["searchable", "processed"]

# Delay before each poll, in seconds; the last repeats. Each is jittered by up to 20 % either way.
PROCESSING_BACKOFF: tuple[float, ...] = (0.5, 1.0, 2.0, 4.0, 5.0)
_JITTER = 0.2
_BATCH_LIMIT = 100
DEFAULT_WAIT_TIMEOUT = 120.0

_ERROR_STATES = frozenset({"failed", "discarded", "superseded"})


def processing_backoff(step: int, random: Callable[[], float]) -> float:
    """The delay before poll number ``step`` (0 first): the schedule's step times a factor in [0.8, 1.2)."""
    base = PROCESSING_BACKOFF[min(step, len(PROCESSING_BACKOFF) - 1)]
    return base * (1 - _JITTER + 2 * _JITTER * random())


@dataclass(frozen=True)
class _Sleep:
    seconds: float


@dataclass(frozen=True)
class _Read:
    version_ids: list[str]


_Plan = Generator[Union[_Sleep, _Read], Any, "list[types.WriteStatus]"]


def _judge(status: types.WriteStatus, until: Until, allow_no_content: bool) -> str:
    """``done``, ``pending`` or ``error``."""
    state = str(status["state"])
    if state == "processed":
        return "done"
    if state == "no_content":
        return "done" if allow_no_content else "error"
    if state in _ERROR_STATES:
        return "error"
    if until == "searchable" and (state == "searchable" or status.get("searchable") is True):
        return "done"
    if state in ("accepted", "searchable"):
        return "pending"
    # A state this SDK does not know yet: the service's ``terminal`` says whether waiting can still help.
    return "error" if status.get("terminal") is True else "pending"


def _transient(error: MirabaseError) -> bool:
    return isinstance(error, MirabaseConnectionError) or error.status == 429 or error.status >= 500


def _version_id_of(target: ProcessingTarget) -> str:
    version_id = target if isinstance(target, str) else target.get("version_id")
    if not isinstance(version_id, str) or not version_id:
        raise MirabaseConfigError(
            "missing_version_id", "Pass a version id or a write receipt that has version_id.", "fix_request"
        )
    return version_id


def _receipt_status(target: ProcessingTarget, version_id: str) -> types.WriteStatus | None:
    if isinstance(target, str):
        return None
    status = target.get("status")
    if isinstance(status, Mapping) and status.get("version_id") == version_id:
        return cast("types.WriteStatus", status)
    return None


def _not_found(version_id: str) -> MirabaseNotFoundError:
    return MirabaseNotFoundError(
        status=404,
        code="not_found",
        message=f"Version {version_id} does not exist or you cannot see it",
        retryable=False,
        type="not_found",
        operation="Versions_batchStatus",
    )


def _plan(
    writes: Sequence[ProcessingTarget],
    *,
    until: Until,
    timeout: float,
    allow_no_content: bool,
    many: bool,
    monotonic: Callable[[], float],
    random: Callable[[], float],
) -> _Plan:
    """Yields ``_Sleep`` (send back ``None``) and ``_Read`` (send back the results for those ids, in order, or throw
    the ``MirabaseError`` the read raised). Returns the statuses in the order of ``writes``."""
    operation = "Versions_batchStatus" if many else "Versions_status"
    group_size = _BATCH_LIMIT if many else 1
    ids = [_version_id_of(write) for write in writes]
    latest: dict[str, types.WriteStatus] = {}
    for write, version_id in zip(writes, ids):
        status = _receipt_status(write, version_id)
        if status is not None:
            latest[version_id] = status

    def known() -> list[types.WriteStatus | None]:
        return [latest.get(version_id) for version_id in ids]

    deadline = monotonic() + timeout
    step = 0
    retry_after: float | None = None
    polled = False
    while True:
        pending: list[str] = []
        for version_id in dict.fromkeys(ids):
            status = latest.get(version_id)
            if status is None:
                pending.append(version_id)
                continue
            verdict = _judge(status, until, allow_no_content)
            if verdict == "error":
                raise ProcessingError(status, statuses=known() if many else None, operation=operation)
            if verdict == "pending":
                pending.append(version_id)
        if not pending:
            return [latest[version_id] for version_id in ids]

        # Poll at once only when a version has no status yet; a receipt's status was read just now.
        if polled or all(version_id in latest for version_id in pending):
            remaining = deadline - monotonic()
            if remaining <= 0:
                first = pending[0]
                last = latest.get(first)
                if len(pending) == 1:
                    state = last["state"] if last is not None else "pending"
                    message = f"Version {first} is still {state} after {timeout:g} s"
                else:
                    message = f"{len(pending)} versions are still processing after {timeout:g} s"
                raise ProcessingTimeout(
                    message,
                    version_id=first,
                    last_status=last,
                    statuses=known() if many else None,
                    operation=operation,
                )
            delay = retry_after if retry_after is not None else processing_backoff(step, random)
            step += 1
            retry_after = None
            yield _Sleep(min(delay, remaining))
        polled = True
        try:
            for start in range(0, len(pending), group_size):
                results: list[types.WriteStatusResult] = yield _Read(pending[start : start + group_size])
                for result in results:
                    if "state" not in result:
                        raise _not_found(result["version_id"])
                    latest[result["version_id"]] = cast("types.WriteStatus", result)
        except MirabaseError as error:
            if not _transient(error):
                raise
            seconds = error.retry_after_seconds if error.status in (429, 503) else None
            retry_after = seconds


def _drive(plan: _Plan, read: Callable[[list[str]], list[Any]], sleep: Callable[[float], None]) -> list[types.WriteStatus]:
    try:
        step = next(plan)
        while True:
            if isinstance(step, _Sleep):
                sleep(step.seconds)
                step = plan.send(None)
                continue
            try:
                results = read(step.version_ids)
            except MirabaseError as error:
                step = plan.throw(error)
                continue
            step = plan.send(results)
    except StopIteration as done:
        return done.value
    finally:
        plan.close()


async def _drive_async(
    plan: _Plan,
    read: Callable[[list[str]], list[Any]],
    sleep: Callable[[float], Awaitable[None]],
) -> list[types.WriteStatus]:
    try:
        step = next(plan)
        while True:
            if isinstance(step, _Sleep):
                await sleep(step.seconds)
                step = plan.send(None)
                continue
            try:
                results = await asyncio.to_thread(read, step.version_ids)
            except MirabaseError as error:
                step = plan.throw(error)
                continue
            step = plan.send(results)
    except StopIteration as done:
        return done.value
    finally:
        plan.close()


class Processing(Resource):
    """The processing status of what a write produced, and waiting for it.

    ``sleep``, ``monotonic`` and ``random`` replace the clock, the pause between polls and the source of jitter; they
    are for tests. ``sleep`` defaults to the client's ``sleep``."""

    def __init__(
        self,
        context: ClientContext,
        *,
        sleep: Callable[[float], None] | None = None,
        monotonic: Callable[[], float] | None = None,
        random: Callable[[], float] | None = None,
    ) -> None:
        super().__init__(context)
        self._sleep = sleep
        self.monotonic = monotonic or time.monotonic
        self.random = random or _random.random

    def status(self, version_id: str, *, options: RequestOptions | None = None) -> types.WriteStatus:
        """The processing status of one version. A version that does not exist or that you cannot see raises
        ``MirabaseNotFoundError``."""
        return self._ops.versions_status(version_id=version_id, options=options)

    def batch_status(
        self, version_ids: Sequence[str], *, options: RequestOptions | None = None
    ) -> list[types.WriteStatusResult]:
        """The processing status of many versions, one result per id in the order given, sent 100 ids a request. A
        version that does not exist or that you cannot see is ``{"version_id": ..., "error": {"code": "not_found"}}``,
        not an error."""
        repeatable = replace(options or RequestOptions(), repeatable=True)
        results: list[types.WriteStatusResult] = []
        for start in range(0, len(version_ids), _BATCH_LIMIT):
            group = list(version_ids[start : start + _BATCH_LIMIT])
            results.extend(self._ops.versions_batch_status(body={"version_ids": group}, options=repeatable)["data"])
        return results

    def wait(
        self,
        write: ProcessingTarget,
        *,
        until: Until = "processed",
        timeout: float = DEFAULT_WAIT_TIMEOUT,
        allow_no_content: bool = False,
        options: RequestOptions | None = None,
    ) -> types.WriteStatus:
        """Wait until the write's version is processed (or searchable, with ``until="searchable"``) and return its
        status.

        A receipt whose ``status`` already says so returns at once, without a request. Otherwise this polls
        ``GET /v2/versions/{version_id}/status`` after 0.5, 1, 2 and 4 seconds, then every 5 seconds, each jittered by
        20 %; a 429 or 503 waits its ``Retry-After`` instead, and other 5xx or network failures wait the next step.

        Raises ``ProcessingError`` when the version ends ``failed``, ``discarded`` or ``superseded``, or
        ``no_content`` unless ``allow_no_content=True``; ``MirabaseNotFoundError`` when the version does not exist or
        you cannot see it; ``ProcessingTimeout``, with the last status read, when ``timeout`` seconds run out
        (processing continues)."""
        plan = self._plan([write], until, timeout, allow_no_content, many=False)
        return _drive(plan, self._reader(many=False, options=options), self._sleeper())[0]

    def wait_all(
        self,
        writes: Sequence[ProcessingTarget],
        *,
        until: Until = "processed",
        timeout: float = DEFAULT_WAIT_TIMEOUT,
        allow_no_content: bool = False,
        options: RequestOptions | None = None,
    ) -> list[types.WriteStatus]:
        """``wait`` for many writes at once, returning their statuses in the order given. Polls
        ``POST /v2/versions/batch-status`` with the versions still pending, 100 a request, on the same schedule as
        ``wait``. Raises as soon as any version fails (``ProcessingError``, with ``statuses`` holding what is known of
        every write) or is not found (``MirabaseNotFoundError``); ``ProcessingTimeout`` names the first write still
        pending."""
        plan = self._plan(writes, until, timeout, allow_no_content, many=True)
        return _drive(plan, self._reader(many=True, options=options), self._sleeper())

    def _plan(
        self, writes: Sequence[ProcessingTarget], until: Until, timeout: float, allow_no_content: bool, *, many: bool
    ) -> _Plan:
        return _plan(
            writes,
            until=until,
            timeout=timeout,
            allow_no_content=allow_no_content,
            many=many,
            monotonic=self.monotonic,
            random=self.random,
        )

    def _sleeper(self) -> Callable[[float], None]:
        return self._sleep if self._sleep is not None else self._http.sleep

    def _reader(self, *, many: bool, options: RequestOptions | None) -> Callable[[list[str]], list[Any]]:
        # The wait owns the schedule, so the transport does not retry on its own.
        once = replace(options or RequestOptions(), max_retries=0, repeatable=True)
        if many:
            return lambda ids: list(self._ops.versions_batch_status(body={"version_ids": ids}, options=once)["data"])
        return lambda ids: [self._ops.versions_status(version_id=ids[0], options=once)]


class AsyncProcessing:
    """``Processing`` for ``asyncio``. Waiting sleeps with ``asyncio.sleep``, so cancelling the task stops the wait
    between polls; a request already in flight finishes on its worker thread."""

    def __init__(
        self,
        target: Processing,
        *,
        sleep: Callable[[float], Awaitable[None]] | None = None,
    ) -> None:
        self._target = target
        self._sleep = sleep or asyncio.sleep

    async def status(self, version_id: str, *, options: RequestOptions | None = None) -> types.WriteStatus:
        return await asyncio.to_thread(self._target.status, version_id, options=options)

    async def batch_status(
        self, version_ids: Sequence[str], *, options: RequestOptions | None = None
    ) -> list[types.WriteStatusResult]:
        return await asyncio.to_thread(self._target.batch_status, version_ids, options=options)

    async def wait(
        self,
        write: ProcessingTarget,
        *,
        until: Until = "processed",
        timeout: float = DEFAULT_WAIT_TIMEOUT,
        allow_no_content: bool = False,
        options: RequestOptions | None = None,
    ) -> types.WriteStatus:
        plan = self._target._plan([write], until, timeout, allow_no_content, many=False)
        return (await _drive_async(plan, self._target._reader(many=False, options=options), self._sleep))[0]

    async def wait_all(
        self,
        writes: Sequence[ProcessingTarget],
        *,
        until: Until = "processed",
        timeout: float = DEFAULT_WAIT_TIMEOUT,
        allow_no_content: bool = False,
        options: RequestOptions | None = None,
    ) -> list[types.WriteStatus]:
        plan = self._target._plan(writes, until, timeout, allow_no_content, many=True)
        return await _drive_async(plan, self._target._reader(many=True, options=options), self._sleep)
