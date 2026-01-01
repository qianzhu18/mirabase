"""How the wrapper deals with provider SDK objects: a facade that replaces a few attributes, and observation of streams.
No provider package is imported here; everything is recognised by shape."""

from __future__ import annotations

import inspect
from typing import Any, AsyncIterator, Awaitable, Callable, Iterator


def is_async_callable(function: Any) -> bool:
    """Whether `function` is async. Both providers' async `create` is wrapped in a plain function that validates
    arguments, for which `iscoroutinefunction` answers False, so the function under `__wrapped__` is checked too. A
    wrong answer means fetching context synchronously on the event loop."""
    if inspect.iscoroutinefunction(function):
        return True
    try:
        return inspect.iscoroutinefunction(inspect.unwrap(function))
    except ValueError:
        return False


class Facade:
    """A facade over the original object: replaced attributes come from us, everything else from the original. Methods
    are the original's bound methods, so behaviour is unchanged."""

    def __init__(self, target: Any, replaced: dict[str, Any]) -> None:
        object.__setattr__(self, "_mirabase_target", target)
        object.__setattr__(self, "_mirabase_replaced", replaced)

    # `isinstance(client, OpenAI)` still holds (it checks type(), then `__class__`): some libraries check it before
    # accepting a client.
    @property  # type: ignore[misc]
    def __class__(self) -> Any:
        return type(object.__getattribute__(self, "_mirabase_target"))

    def __getattr__(self, name: str) -> Any:
        replaced = object.__getattribute__(self, "_mirabase_replaced")
        if name in replaced:
            return replaced[name]
        return getattr(object.__getattribute__(self, "_mirabase_target"), name)

    def __setattr__(self, name: str, value: Any) -> None:
        replaced = object.__getattribute__(self, "_mirabase_replaced")
        if name in replaced:
            # Another library wrapping `create` again (get, then set) replaces the one on the facade; the original
            # client is untouched.
            replaced[name] = value
        else:
            setattr(object.__getattribute__(self, "_mirabase_target"), name, value)

    def __dir__(self) -> list[str]:
        target = object.__getattribute__(self, "_mirabase_target")
        return sorted({*dir(target), *object.__getattribute__(self, "_mirabase_replaced")})

    def __repr__(self) -> str:
        return f"<mirabase memory around {object.__getattribute__(self, '_mirabase_target')!r}>"

    # `with OpenAI() as client:` looks special methods up on the type, where `__getattr__` is not consulted, so forward
    # them explicitly.
    def __enter__(self) -> Any:
        object.__getattribute__(self, "_mirabase_target").__enter__()
        return self

    def __exit__(self, *exc: Any) -> Any:
        return object.__getattribute__(self, "_mirabase_target").__exit__(*exc)

    async def __aenter__(self) -> Any:
        await object.__getattribute__(self, "_mirabase_target").__aenter__()
        return self

    async def __aexit__(self, *exc: Any) -> Any:
        return await object.__getattribute__(self, "_mirabase_target").__aexit__(*exc)


Read = Callable[[Any], str]
Failed = Callable[[BaseException], None]


def _observing(inner: Iterator[Any], read: Read, done: Callable[[str], Any], failed: Failed) -> Iterator[Any]:
    """Pass every event through unchanged, collect the text, and hand it over at the end. A stream closed early or
    failing midway hands nothing over: the generator never reaches its last line."""
    pieces: list[str] = []
    reading = True
    for event in inner:
        if reading:
            try:
                pieces.append(read(event))
            except Exception as error:  # noqa: BLE001 - an event that cannot be read: this turn is not stored, the stream goes on
                reading = False
                failed(error)
        yield event
    if reading:
        done("".join(pieces))


async def _aobserving(inner: AsyncIterator[Any], read: Read, done: Callable[[str], Awaitable[Any]], failed: Failed) -> AsyncIterator[Any]:
    pieces: list[str] = []
    reading = True
    async for event in inner:
        if reading:
            try:
                pieces.append(read(event))
            except Exception as error:  # noqa: BLE001
                reading = False
                failed(error)
        yield event
    if reading:
        await done("".join(pieces))


def _swap_iterator(stream: Any, method: str, observe: Callable[[Any], Any]) -> bool:
    """Both providers' `Stream` keep the event source in `_iterator`, which `for`, `next()` and `with` all read. Replace
    it in place so the caller gets the same object back: `isinstance(stream, Stream)`, `stream.response` and `close()`
    are unchanged."""
    inner = getattr(stream, "_iterator", None)
    if inner is None or not hasattr(inner, method):
        return False
    try:
        stream._iterator = observe(inner)
    except (AttributeError, TypeError):
        return False
    return True


def observe_stream(stream: Any, read: Read, done: Callable[[str], Any], failed: Failed) -> Any:
    """A provider SDK stream: when it ends normally, the collected text goes to `done`. Anything that is not a stream is
    returned unchanged."""
    if _swap_iterator(stream, "__next__", lambda inner: _observing(inner, read, done, failed)):
        return stream
    if hasattr(stream, "__iter__") or hasattr(stream, "__next__"):
        return ObservedStream(stream, read, done, failed)
    return stream


def observe_async_stream(stream: Any, read: Read, done: Callable[[str], Awaitable[Any]], failed: Failed) -> Any:
    if _swap_iterator(stream, "__anext__", lambda inner: _aobserving(inner, read, done, failed)):
        return stream
    if hasattr(stream, "__aiter__"):
        return ObservedAsyncStream(stream, read, done, failed)
    return stream


class ObservedStream:
    """Any other iterable (a hand-made client for a compatible API, a generator): there is no `_iterator` to replace, so
    it is wrapped."""

    def __init__(self, stream: Any, read: Read, done: Callable[[str], Any], failed: Failed) -> None:
        self._stream = stream
        self._read = read
        self._done = done
        self._failed = failed
        self._iterator: Any = None
        self._text = ""
        # Nothing is stored after an early close, a failure midway, an unreadable event, or once the text has been
        # handed over.
        self._open = True

    def __getattr__(self, name: str) -> Any:
        return getattr(self._stream, name)

    def _observe(self, event: Any) -> None:
        if not self._open:
            return
        try:
            self._text += self._read(event)
        except Exception as error:  # noqa: BLE001
            self._open = False
            self._failed(error)

    def _take(self) -> str | None:
        if not self._open:
            return None
        self._open = False
        return self._text

    def __iter__(self) -> "ObservedStream":
        return self

    def __next__(self) -> Any:
        if self._iterator is None:
            self._iterator = iter(self._stream)
        try:
            event = next(self._iterator)
        except StopIteration:
            text = self._take()
            if text is not None:
                self._done(text)
            raise
        except BaseException:
            self._open = False
            raise
        self._observe(event)
        return event

    def __enter__(self) -> "ObservedStream":
        self._stream.__enter__()
        return self

    def __exit__(self, *exc: Any) -> Any:
        return self._stream.__exit__(*exc)

    def close(self) -> Any:
        self._open = False
        return self._stream.close()


class ObservedAsyncStream(ObservedStream):
    def __aiter__(self) -> "ObservedAsyncStream":
        return self

    async def __anext__(self) -> Any:
        if self._iterator is None:
            self._iterator = self._stream.__aiter__()
        try:
            event = await self._iterator.__anext__()
        except StopAsyncIteration:
            text = self._take()
            if text is not None:
                await self._done(text)
            raise
        except BaseException:
            self._open = False
            raise
        self._observe(event)
        return event

    async def __aenter__(self) -> "ObservedAsyncStream":
        await self._stream.__aenter__()
        return self

    async def __aexit__(self, *exc: Any) -> Any:
        return await self._stream.__aexit__(*exc)
