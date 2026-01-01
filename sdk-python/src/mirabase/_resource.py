from __future__ import annotations

from typing import Any, Callable, Literal, Protocol, TypeVar

from ._errors import MirabaseConfigError
from ._generated.operations import DeveloperOperations
from ._http import HttpClient

F = TypeVar("F", bound=Callable[..., Any])


def lazy(function: F) -> F:
    """Marks a method that returns an iterator without doing I/O, for the async wrapper."""
    function.__mirabase_lazy__ = True  # type: ignore[attr-defined]
    return function


def one_space(space: str | None, space_id: str | None) -> str | None:
    """``space`` or its alias ``space_id`` (the REST field name). Two different values raise ``conflicting_space``."""
    if space is not None and space_id is not None and space != space_id:
        raise MirabaseConfigError(
            "conflicting_space",
            '"space" and "space_id" name different Spaces. Pass one of them.',
            "fix_request",
        )
    return space if space is not None else space_id


class ClientContext(Protocol):
    ops: DeveloperOperations
    http: HttpClient

    def space_id(self, override: str | None) -> str: ...

    @property
    def pinned_space(self) -> str | None: ...


class Resource:
    def __init__(self, context: ClientContext) -> None:
        self._context = context
        self._ops = context.ops
        self._http = context.http

    def _space(self, override: str | None) -> str:
        return self._context.space_id(override)

    def _space_filter(self, space: str | None, spaces: Literal["all"] | None) -> str | None:
        """The ``space_id`` a list call sends: ``spaces="all"`` sends none, then the Space the call names, then the
        Space the client is pinned to. An unpinned client sends none unless the call names one, so it lists every
        Space the key can read (``entries.list``, ``memories.list``, ``audit.events``)."""
        if spaces == "all":
            return None
        if spaces is not None:
            raise MirabaseConfigError(
                "invalid_spaces",
                'A list call takes one Space in space=, or spaces="all" for every Space the key can read.',
                "fix_request",
            )
        return space or self._context.pinned_space
