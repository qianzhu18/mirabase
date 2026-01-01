"""A client pinned to a Space reads that Space only, in every call that takes a Space filter.

At one point ``search``, ``context`` and ``answer`` honoured the pin, but ``entries.list`` and
``memories.list`` on a pinned client still listed every Space the key can read, so per-user code leaked across
users. The list of calls with a Space filter is read from the generated client, not written down by hand: a new
operation with a Space filter fails ``test_every_space_filter_is_pinned_or_exempt`` until it is pinned here.
"""

from __future__ import annotations

import inspect
import json
import os
import re
import typing
import unittest
from typing import Any, Callable
from unittest import mock

from fake_server import FakeServer
from mirabase import DEFAULT_BASE_URL, AsyncMirabase, Mirabase, MirabaseConfigError
from mirabase._generated.operations import OPERATIONS, DeveloperOperations

SPACE_NAME = re.compile(r"space")


def _typed_dict_keys(annotation: Any) -> set[str]:
    """Keys of a request body type, through ``X | None`` and unions of bodies."""
    keys: set[str] = set()
    for candidate in typing.get_args(annotation) or (annotation,):
        if typing.is_typeddict(candidate):
            keys |= set(candidate.__required_keys__) | set(candidate.__optional_keys__)
    return keys


def space_filters_in_generated_client() -> dict[str, set[str]]:
    """Operation id -> the Space-filter fields it takes in its query or body. A ``{space_id}`` in the path is not a
    filter: the resources always fill it from the pinned Space, else the default Space."""
    found: dict[str, set[str]] = {}
    for name, method in inspect.getmembers(DeveloperOperations, inspect.isfunction):
        if name.startswith("_"):
            continue
        ids = re.findall(r'OPERATIONS\["([A-Za-z]+_[A-Za-z]+)"\]', inspect.getsource(method))
        assert len(set(ids)) == 1, name
        operation = OPERATIONS[ids[0]]
        fields: set[str] = set()
        for parameter in inspect.signature(method).parameters:
            if parameter == "body":
                # Only the body's annotation is evaluated: the module's other forward references need not resolve.
                annotation = method.__annotations__["body"]
                body = eval(annotation, method.__globals__) if isinstance(annotation, str) else annotation
                fields |= {f"body.{key}" for key in _typed_dict_keys(body) if SPACE_NAME.search(key)}
            elif SPACE_NAME.search(parameter) and "{" + parameter + "}" not in operation["path"]:
                fields.add(f"query.{parameter}")
        if fields:
            found[ids[0]] = fields
    return found


ENTRY_PAGE = {"json": {"data": []}}


def _first(paginator: Any) -> None:
    for _ in paginator:
        break


# Operation id -> (field, call on a client, call naming spc_y, call with spaces="all" or None when the call has no
# such spelling). Each call returns nothing; the fake server records the request.
Call = Callable[[Mirabase], None]
PINNED: dict[str, tuple[str, Call, Call, Call | None]] = {
    "Entries_list": (
        "query.space_id",
        lambda mb: _first(mb.entries.list()),
        lambda mb: _first(mb.entries.list(space="spc_y")),
        lambda mb: _first(mb.entries.list(spaces="all")),
    ),
    "Memories_list": (
        "query.space_id",
        lambda mb: _first(mb.memories.list()),
        lambda mb: _first(mb.memories.list(space="spc_y")),
        lambda mb: _first(mb.memories.list(spaces="all")),
    ),
    "ForgetRequests_list": (
        "query.space_id",
        lambda mb: _first(mb.memories.forget_requests()),
        lambda mb: _first(mb.memories.forget_requests(space="spc_y")),
        lambda mb: _first(mb.memories.forget_requests(spaces="all")),
    ),
    "Audit_events": (
        "query.space_id",
        lambda mb: _first(mb.audit.events()),
        lambda mb: _first(mb.audit.events(space="spc_y")),
        lambda mb: _first(mb.audit.events(spaces="all")),
    ),
    "Retrieval_search": (
        "body.space_ids",
        lambda mb: mb.search("q"),
        lambda mb: mb.search("q", space="spc_y"),
        lambda mb: mb.search("q", spaces="all"),
    ),
    "Retrieval_buildContext": (
        "body.space_ids",
        lambda mb: mb.context("t"),
        lambda mb: mb.context("t", space="spc_y"),
        lambda mb: mb.context("t", spaces="all"),
    ),
    "Retrieval_answer": (
        "body.space_ids",
        lambda mb: mb.answer("w"),
        lambda mb: mb.answer("w", space="spc_y"),
        lambda mb: mb.answer("w", spaces="all"),
    ),
    # One entity's facts, pinned like the TypeScript SDK's `mb.knowledge.entity(id)`.
    "Knowledge_entity": (
        "query.space_id",
        lambda mb: mb.knowledge.entity("ent_1"),
        lambda mb: mb.knowledge.entity("ent_1", space="spc_y"),
        lambda mb: mb.knowledge.entity("ent_1", spaces="all"),
    ),
    # A project memory with no `space_id` goes to the client's Space; a memory of another scope has none.
    "Memories_create": (
        "body.space_id",
        lambda mb: mb.memories.create({"scope": "project", "kind": "note", "text": "t"}),
        lambda mb: mb.memories.create({"scope": "project", "kind": "note", "text": "t", "space_id": "spc_y"}),
        None,
    ),
}

EXEMPT: dict[str, str] = {
    "ApiKeys_create": "allowed_space_ids grants Spaces to the new key; it is not a filter on what this call reads",
    # Same exemptions as the TypeScript SDK (`sdk/src/developer/space-pin.test.ts`), added at the merge: the Python
    # list had not been updated when usage control added the two operations.
    "UsageControl_usage": "space_id narrows the account's token report (billing, account-wide); a pinned Space must not hide the rest of the bill",
    "UsageControl_exportUsage": "space_id narrows the account's token report (billing, account-wide); a pinned Space must not hide the rest of the bill",
}

ROUTES = {
    "Entries_list": ("GET", "/v2/entries", ENTRY_PAGE),
    "Memories_list": ("GET", "/v2/memories", ENTRY_PAGE),
    "ForgetRequests_list": ("GET", "/v2/forget-requests", ENTRY_PAGE),
    "Audit_events": ("GET", "/v2/audit/events", ENTRY_PAGE),
    "Retrieval_search": ("POST", "/v2/retrieval/search", {"json": {"data": []}}),
    "Retrieval_buildContext": ("POST", "/v2/retrieval/context", {"json": {"pack_id": "pack_1", "items": []}}),
    "Retrieval_answer": ("POST", "/v2/retrieval/answer", {"json": {"status": "answered", "answer": "a", "citations": []}}),
    "Memories_create": ("POST", "/v2/memories", {"status": 201, "json": {"id": "mem_1", "scope": "project"}}),
    "Knowledge_entity": ("GET", "/v2/knowledge/entities/ent_1", {"json": {"id": "ent_1", "facts": []}}),
}


class SpacePin(unittest.TestCase):
    def setUp(self) -> None:
        self.server = FakeServer().with_default_space()
        self.addCleanup(self.server.stop)
        for method, path, reply in ROUTES.values():
            self.server.route(method, path, reply)

    def client(self, **options: Any) -> Mirabase:
        return Mirabase(api_key="mb_live_test", base_url=self.server.url, **options)

    def sent(self, operation: str) -> list[Any]:
        """The Space filter of each request sent for ``operation``: a query value, a body list, or None."""
        method, path, _ = ROUTES[operation]
        field = PINNED[operation][0]
        place, name = field.split(".")
        values = []
        for request in self.server.to(method, path):
            values.append(request.query.get(name) if place == "query" else json.loads(request.body).get(name))
        return values

    def test_every_space_filter_is_pinned_or_exempt(self) -> None:
        found = space_filters_in_generated_client()
        self.assertEqual(set(found), set(PINNED) | set(EXEMPT), "pin the new operation's SDK method, or exempt it with a reason")
        for operation, (field, *_rest) in PINNED.items():
            self.assertIn(field, found[operation], operation)
        self.assertEqual(set(OPERATIONS) >= set(ROUTES), True)

    def test_a_pinned_client_sends_its_space(self) -> None:
        for operation, (field, call, _named, _all) in PINNED.items():
            with self.subTest(operation=operation):
                call(self.client().space("spc_x"))
                call(self.client(space="spc_x"))
                expected = ["spc_x"] if field.endswith("space_ids") else "spc_x"
                self.assertEqual(self.sent(operation), [expected, expected])

    def test_a_call_that_names_a_space_or_all_overrides_the_pin(self) -> None:
        for operation, (field, _call, named, everything) in PINNED.items():
            with self.subTest(operation=operation):
                pinned = self.client().space("spc_x")
                named(pinned)
                if everything is not None:
                    everything(pinned)
                expected: list[Any] = [["spc_y"] if field.endswith("space_ids") else "spc_y"]
                if everything is not None:
                    expected.append(None)
                self.assertEqual(self.sent(operation), expected)

    def test_a_client_that_is_not_pinned_lists_every_space(self) -> None:
        mb = self.client()
        for operation in ("Entries_list", "Memories_list", "Audit_events"):
            PINNED[operation][1](mb)
            self.assertEqual(self.sent(operation), [None], operation)

    def test_spaces_on_a_list_takes_only_all(self) -> None:
        with self.assertRaises(MirabaseConfigError) as caught:
            _first(self.client().space("spc_x").entries.list(spaces=["spc_y"]))  # type: ignore[arg-type]
        self.assertEqual(caught.exception.code, "invalid_spaces")
        self.assertEqual(self.server.to("GET", "/v2/entries"), [])

    def test_the_async_client_keeps_the_pin_on_lists(self) -> None:
        import asyncio

        async def run() -> None:
            mb = AsyncMirabase(api_key="mb_live_test", base_url=self.server.url).space("spc_x")
            async for _ in mb.entries.list():
                break
            async for _ in mb.memories.list():
                break

        asyncio.run(run())
        self.assertEqual(self.sent("Entries_list"), ["spc_x"])
        self.assertEqual(self.sent("Memories_list"), ["spc_x"])


class BaseUrlFromEnvironment(unittest.TestCase):
    def setUp(self) -> None:
        self.server = FakeServer()
        self.addCleanup(self.server.stop)
        self.server.route("GET", "/v2/whoami", {"json": {"tenant_id": "t"}})

    def test_mirabase_api_url_is_used_when_no_base_url_is_given(self) -> None:
        with mock.patch.dict(os.environ, {"MIRABASE_API_KEY": "mb_live_env", "MIRABASE_API_URL": self.server.url}):
            Mirabase().whoami()
        self.assertEqual(len(self.server.to("GET", "/v2/whoami")), 1)

    def test_an_explicit_base_url_wins(self) -> None:
        with mock.patch.dict(os.environ, {"MIRABASE_API_URL": "http://127.0.0.1:9/never"}):
            Mirabase(api_key="mb_live_test", base_url=self.server.url).whoami()
        self.assertEqual(len(self.server.to("GET", "/v2/whoami")), 1)

    def test_unset_or_empty_falls_back_to_the_default(self) -> None:
        for value in (None, "", "   "):
            environment = {key: item for key, item in os.environ.items() if key != "MIRABASE_API_URL"}
            if value is not None:
                environment["MIRABASE_API_URL"] = value
            with self.subTest(value=value), mock.patch.dict(os.environ, environment, clear=True):
                client = Mirabase(api_key="mb_live_test")
                self.assertEqual(client.http._base_url, DEFAULT_BASE_URL)


if __name__ == "__main__":
    unittest.main()
