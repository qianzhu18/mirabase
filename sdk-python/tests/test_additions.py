""": error classes, connection messages, Spaces by your own id, conversations, search metadata,
explicit retrieval keywords and the async client's lifecycle."""

from __future__ import annotations

import asyncio
import inspect
import json
import os
import threading
import tomllib
import traceback
import unittest
from pathlib import Path
from unittest import mock

import mirabase
from fake_server import FakeServer, api_error
from mirabase import (
    AsyncMirabase,
    Mirabase,
    MirabaseAuthenticationError,
    MirabaseConfigError,
    MirabaseConflictError,
    MirabaseConnectionError,
    MirabaseError,
    MirabaseNotFoundError,
    MirabasePermissionError,
    MirabaseRateLimitError,
    MirabaseServerError,
    MirabaseValidationError,
    SearchHits,
)
from mirabase._generated import types
from mirabase._http import USER_AGENT

WROTE = {"entry": {"id": "ent_1"}, "version_id": "ver_1", "version_created": True}


class Base(unittest.TestCase):
    def setUp(self) -> None:
        self.server = FakeServer()
        self.addCleanup(self.server.stop)
        self.sleeps: list[float] = []

    def client(self, **options) -> Mirabase:
        return Mirabase(api_key="mb_live_test", base_url=self.server.url, sleep=self.sleeps.append, **options)

    def client_async(self, **options) -> AsyncMirabase:
        return AsyncMirabase(api_key="mb_live_test", base_url=self.server.url, sleep=self.sleeps.append, **options)


class Version(unittest.TestCase):
    def test_the_package_and_the_project_file_agree(self) -> None:
        project = tomllib.loads((Path(__file__).parent.parent / "pyproject.toml").read_text("utf-8"))
        self.assertEqual(mirabase.__version__, project["project"]["version"])
        # The number itself is set by sdk/scripts/set-version.mjs, which `--check`s every place that carries it.
        self.assertEqual(USER_AGENT, f"mirabase-python/{mirabase.__version__}")

    def test_the_version_is_final_or_a_release_candidate(self) -> None:
        # PEP 440 spelling of the TypeScript SDK's X.Y.Z / X.Y.Z-rc.N; additions.test.ts there checks the two agree.
        self.assertRegex(mirabase.__version__, r"^\d+\.\d+\.\d+(rc\d+)?$")


class ErrorClasses(Base):
    def test_the_class_follows_the_status(self) -> None:
        expected = {
            400: MirabaseValidationError,
            401: MirabaseAuthenticationError,
            403: MirabasePermissionError,
            404: MirabaseNotFoundError,
            409: MirabaseConflictError,
            410: mirabase.MirabaseGoneError,
            412: mirabase.MirabasePreconditionFailedError,
            422: MirabaseValidationError,
            429: MirabaseRateLimitError,
            500: MirabaseServerError,
            503: MirabaseServerError,
            402: mirabase.MirabasePaymentRequiredError,
            413: MirabaseError,
        }
        for status, kind in expected.items():
            self.server.queue("GET", "/v2/whoami", api_error(status, "some_code", retryable=False))
            with self.assertRaises(MirabaseError) as caught:
                self.client().whoami()
            self.assertIs(type(caught.exception), kind, status)
            self.assertEqual((caught.exception.status, caught.exception.code), (status, "some_code"))

    def test_a_failure_without_an_envelope_still_gets_its_class(self) -> None:
        self.server.route("GET", "/v2/whoami", {"status": 404, "text": "<html>"})
        with self.assertRaises(MirabaseNotFoundError) as caught:
            self.client().whoami()
        error = caught.exception
        self.assertEqual((error.code, error.type, error.limit, error.errors, error.body), ("http_404", None, None, None, None))

    def test_type_limit_errors_and_body(self) -> None:
        problems = [
            {"field": "limit", "code": "too_big", "message": "limit must be at most 100"},
            {"field": "query", "code": "too_small", "message": "query must not be empty"},
        ]
        refused = api_error(422, "validation_error", retryable=False, field="limit", type="invalid_request", errors=problems)
        self.server.route("POST", "/v2/retrieval/search", refused)
        with self.assertRaises(MirabaseValidationError) as caught:
            self.client().search("", limit=1000)
        error = caught.exception
        self.assertEqual((error.type, error.field, error.errors), ("invalid_request", "limit", problems))
        self.assertEqual(error.body, refused["json"])
        self.assertIsNone(error.limit)

        limited = api_error(429, "rate_limited", type="rate_limit", limit="concurrency")
        self.server.route("GET", "/v2/whoami", {**limited, "headers": {"Retry-After": "7"}})
        with self.assertRaises(MirabaseRateLimitError) as caught:
            self.client(max_retries=0).whoami()
        error = caught.exception
        self.assertEqual((error.type, error.limit, error.retry_after_seconds), ("rate_limit", "concurrency", 7.0))
        self.assertIsNone(error.errors)

    def test_a_json_body_that_is_not_an_envelope_is_kept(self) -> None:
        self.server.route("GET", "/v2/whoami", {"status": 400, "json": {"message": "from a gateway"}})
        with self.assertRaises(MirabaseValidationError) as caught:
            self.client().whoami()
        self.assertEqual((caught.exception.code, caught.exception.body), ("http_400", {"message": "from a gateway"}))


class ConnectionFailures(Base):
    def test_says_what_could_not_be_reached_and_why(self) -> None:
        url = self.server.url
        self.server.stop()
        mb = Mirabase(api_key="k", base_url=url, max_retries=0)
        with self.assertRaises(MirabaseConnectionError) as caught:
            mb.whoami()
        error = caught.exception
        self.assertRegex(str(error), rf"^Could not reach {url} \(GET /v2/whoami\): .*\S$")
        self.assertNotIn("Identity_whoami", str(error))
        self.assertEqual((error.operation, error.code, error.status), ("Identity_whoami", "connection_error", 0))
        self.assertIsInstance(error.__cause__, OSError)
        # The path is the one that was sent, without the query.
        with self.assertRaises(MirabaseConnectionError) as caught:
            mb.files.read("/a b.md", space="spc_x")
        self.assertIn("(GET /v2/spaces/spc_x/files): ", str(caught.exception))
        self.server = FakeServer()

    def test_a_timeout_says_how_long_it_waited(self) -> None:
        release = threading.Event()
        self.addCleanup(release.set)

        def slow(_request) -> dict:
            release.wait(5)
            return {"json": {}}

        self.server.route("GET", "/v2/whoami", slow)
        with self.assertRaises(MirabaseConnectionError) as caught:
            self.client(max_retries=0, timeout=0.2).whoami()
        self.assertEqual(str(caught.exception), "GET /v2/whoami timed out after 0.2s.")
        self.assertIsInstance(caught.exception.__cause__, TimeoutError)
        self.assertEqual(caught.exception.operation, "Identity_whoami")


class Pagination(Base):
    def test_a_repeated_cursor_stops_the_walk_with_an_error(self) -> None:
        self.server.route("GET", "/v2/entries", {"json": {"data": [{"id": "ent_1"}], "next_cursor": "cur_1"}})
        with self.assertRaises(MirabaseError) as caught:
            self.client().entries.list().to_list()
        self.assertEqual(caught.exception.code, "pagination_cursor_repeated")
        self.assertEqual(len(self.server.to("GET", "/v2/entries")), 2)

    def test_distinct_cursors_are_followed_to_the_end(self) -> None:
        self.server.queue("GET", "/v2/entries", {"json": {"data": [{"id": "ent_1"}], "next_cursor": "cur_1"}})
        self.server.queue("GET", "/v2/entries", {"json": {"data": [{"id": "ent_2"}]}})
        self.assertEqual([e["id"] for e in self.client().entries.list()], ["ent_1", "ent_2"])


class ApiKeyNeverPrinted(Base):
    KEY = "mb_live_SECRETSECRETSECRET"

    def shown(self, value: object) -> list[str]:
        texts = [repr(value), str(value)]
        try:
            texts.append(repr(vars(value)))
        except TypeError:
            pass
        return texts

    def test_the_client_its_http_layer_and_errors_never_show_the_key(self) -> None:
        url = self.server.url
        mb = Mirabase(api_key=self.KEY, base_url=url, max_retries=0)
        http = mb.http
        for value in (mb, mb.space("spc_1"), http, mb.files, mb.entries):
            for text in self.shown(value):
                self.assertNotIn(self.KEY, text)
        self.server.stop()
        with self.assertRaises(MirabaseConnectionError) as caught:
            mb.whoami()
        for text in (*self.shown(caught.exception), repr(caught.exception.args)):
            self.assertNotIn(self.KEY, text)
        self.server = FakeServer()

    def test_the_key_is_still_sent_as_the_bearer_token(self) -> None:
        self.server.route("GET", "/v2/whoami", {"json": {"tenant_id": "t"}})
        Mirabase(api_key=self.KEY, base_url=self.server.url).whoami()
        self.assertEqual(self.server.to("GET", "/v2/whoami")[0].headers["Authorization"], f"Bearer {self.KEY}")

    # A key with a line break in it reached ``http.client``, which raises
    # ``ValueError: Invalid header value b'Bearer <the key>\n'``: a bare ValueError, with the key, in every traceback.
    # ``open("key.txt").read()`` and a secret made with ``echo`` both end in a line break.
    BAD_KEYS = (
        ("a line break inside", "mb_live_SECRET\nSECRETSECRET", "a line break in it (at character 15 of 27)"),
        ("a carriage return inside", "mb_live_SECRET\rSECRETSECRET", "a line break"),
        ("a second line", KEY + "\nMIRABASE_SPACE=spc_1", "a line break"),
        ("a NUL", KEY + "\0", "a control character in it (at character 27 of 27)"),
        ("a NUL inside", "mb_live_SECRET\0SECRETSECRET", "a control character"),
        ("a DEL", KEY + "\x7f", "a control character"),
        ("a space inside", "mb_live_SECRET SECRETSECRET", "a space"),
        ("a tab inside", "mb_live_SECRET\tSECRETSECRET", "a space"),
        ("a character that is not ASCII", KEY + "\u00e9", "not ASCII"),
        ("a byte order mark", "\ufeff" + KEY, "not ASCII in it (at character 1 of 27)"),
        ("a no-break space at the end", KEY + "\u00a0", "not ASCII"),
        ("a line separator", KEY + "\u2028", "not ASCII"),
        ("a form feed at the end", KEY + "\x0c", "a control character"),
    )

    def test_a_key_that_cannot_be_a_header_is_refused_when_the_client_is_made(self) -> None:
        for name, key, says in self.BAD_KEYS:
            for make in (lambda key=key: Mirabase(api_key=key, base_url=self.server.url, max_retries=0),
                         lambda key=key: AsyncMirabase(api_key=key, base_url=self.server.url, max_retries=0)):
                with self.subTest(name), self.assertRaises(MirabaseConfigError) as caught:
                    make()
                error = caught.exception
                self.assertEqual((error.code, error.action, error.status), ("invalid_api_key", "check_api_key", 0))
                self.assertIn(says, str(error))
                # No part of the key, in any way the error is printed.
                printed = "".join(traceback.format_exception(error)) + repr(error) + repr(error.args) + repr(vars(error))
                self.assertNotIn("SECRET", printed)
                self.assertNotIn("mb_live", printed)
        self.assertEqual(self.server.requests, [])

    def test_a_key_from_the_environment_is_checked_the_same_way(self) -> None:
        with mock.patch.dict(os.environ, {"MIRABASE_API_KEY": "mb_live_SECRET\nSECRETSECRET"}):
            with self.assertRaises(MirabaseConfigError) as caught:
                Mirabase(base_url=self.server.url)
            self.assertIn("a line break", str(caught.exception))
            self.assertNotIn("SECRET", str(caught.exception))
        with mock.patch.dict(os.environ, {"MIRABASE_API_KEY": " \n"}):
            with self.assertRaises(MirabaseConfigError) as caught:
                Mirabase(base_url=self.server.url)
            self.assertEqual(str(caught.exception), "No API key. Pass api_key or set MIRABASE_API_KEY.")

    def test_white_space_around_a_key_is_dropped_so_a_key_read_from_a_file_works(self) -> None:
        self.server.route("GET", "/v2/whoami", {"json": {"tenant_id": "t"}})
        for key in (self.KEY + "\n", self.KEY + "\r\n", " \t" + self.KEY + " \t", "\n\n" + self.KEY + "\n\n"):
            Mirabase(api_key=key, base_url=self.server.url).whoami()
        sent = [request.headers["Authorization"] for request in self.server.to("GET", "/v2/whoami")]
        self.assertEqual(sent, [f"Bearer {self.KEY}"] * 4)

    def test_every_printable_ascii_character_is_allowed_and_a_non_string_is_refused(self) -> None:
        printable = "".join(chr(code) for code in range(0x21, 0x7F))
        self.server.route("GET", "/v2/whoami", {"json": {"tenant_id": "t"}})
        Mirabase(api_key=printable, base_url=self.server.url).whoami()
        self.assertEqual(self.server.to("GET", "/v2/whoami")[0].headers["Authorization"], f"Bearer {printable}")
        with self.assertRaises(MirabaseConfigError) as caught:
            Mirabase(api_key=b"mb_live_SECRETSECRETSECRET", base_url=self.server.url)  # type: ignore[arg-type]
        self.assertEqual(str(caught.exception), "The API key must be a string.")


class SpacesByYourOwnId(Base):
    SPACE = {"id": "spc_42", "name": "User 42", "external_id": "user/42"}
    PATH = "/v2/spaces/ext%3Auser%2F42"

    def test_ensure_puts_the_external_ref_and_the_optional_body(self) -> None:
        self.server.queue("PUT", self.PATH, {"status": 201, "json": self.SPACE})
        self.server.route("PUT", self.PATH, {"json": self.SPACE})
        mb = self.client()
        self.assertEqual(mb.spaces.ensure("user/42", name="User 42", description="Their notes"), self.SPACE)
        self.assertEqual(mb.spaces.ensure("user/42"), self.SPACE)
        first, second = self.server.to("PUT", self.PATH)
        self.assertEqual(json.loads(first.body), {"name": "User 42", "description": "Their notes"})
        self.assertEqual(second.body, b"")

    def test_ensure_is_repeated_after_a_failure(self) -> None:
        self.server.queue("PUT", "/v2/spaces/ext%3Au1", api_error(503, "unavailable"))
        self.server.route("PUT", "/v2/spaces/ext%3Au1", {"json": {"id": "spc_1"}})
        self.assertEqual(self.client().spaces.ensure("u1")["id"], "spc_1")
        self.assertEqual(len(self.server.to("PUT", "/v2/spaces/ext%3Au1")), 2)

    def test_space_for_returns_a_client_pinned_to_that_space(self) -> None:
        self.server.route("PUT", self.PATH, {"status": 201, "json": self.SPACE})
        self.server.route("PUT", "/v2/spaces/spc_42/files", {"json": WROTE})
        self.server.route("POST", "/v2/retrieval/search", {"json": {"data": []}})
        mine = self.client().space_for("user/42", name="User 42")
        self.assertIsInstance(mine, Mirabase)
        self.assertEqual(mine.pinned_space, "spc_42")
        mine.files.write("/a.md", "a")
        mine.search("q")
        self.assertEqual(json.loads(self.server.to("PUT", self.PATH)[0].body), {"name": "User 42"})
        self.assertEqual(len(self.server.to("PUT", "/v2/spaces/spc_42/files")), 1)
        self.assertEqual(
            json.loads(self.server.to("POST", "/v2/retrieval/search")[0].body), {"query": "q", "space_ids": ["spc_42"]}
        )
        # Nothing looked for the default Space.
        self.assertEqual([request.method for request in self.server.requests], ["PUT", "PUT", "POST"])

    def test_the_async_client_does_the_same(self) -> None:
        self.server.route("PUT", "/v2/spaces/ext%3Au1", {"json": {"id": "spc_1"}})
        self.server.route("POST", "/v2/retrieval/search", {"json": {"data": []}})

        async def run() -> None:
            mb = self.client_async()
            self.assertEqual((await mb.spaces.ensure("u1"))["id"], "spc_1")
            mine = await mb.space_for("u1")
            self.assertIsInstance(mine, AsyncMirabase)
            self.assertEqual(mine.pinned_space, "spc_1")
            await mine.search("q")

        asyncio.run(run())
        self.assertEqual(
            json.loads(self.server.to("POST", "/v2/retrieval/search")[0].body), {"query": "q", "space_ids": ["spc_1"]}
        )


class Conversations(Base):
    RECEIPT = {"entry_id": "ent_1", "version_id": "ver_1", "job_id": "job_1"}
    MESSAGES = [{"role": "user", "content": "We ship on Friday."}, {"role": "assistant", "content": "Noted."}]

    def test_add_is_ingest_with_the_conversation_kind(self) -> None:
        self.server.with_default_space()
        self.server.route("POST", "/v2/spaces/spc_default/ingest", {"status": 202, "json": self.RECEIPT})
        self.server.route("POST", "/v2/spaces/spc_x/ingest", {"status": 202, "json": self.RECEIPT})
        mb = self.client()
        self.assertEqual(mb.conversations.add(self.MESSAGES, session_id="chat-42"), self.RECEIPT)
        mb.conversations.add(
            tuple(self.MESSAGES),
            session_id="chat-43",
            space="spc_x",
            title="Launch",
            metadata={"team": "core"},
            redact_secrets=True,
            memory_instructions="Keep dates.",
            memory_exclude=False,
            wait=5,
            idempotency_key="key-1",
        )
        plain = self.server.to("POST", "/v2/spaces/spc_default/ingest")[0]
        self.assertEqual(
            json.loads(plain.body), {"kind": "conversation", "session_id": "chat-42", "messages": self.MESSAGES}
        )
        self.assertIsNone(plain.headers["Prefer"])
        self.assertTrue(plain.headers["Idempotency-Key"])
        full = self.server.to("POST", "/v2/spaces/spc_x/ingest")[0]
        self.assertEqual(
            json.loads(full.body),
            {
                "kind": "conversation",
                "session_id": "chat-43",
                "messages": self.MESSAGES,
                "title": "Launch",
                "metadata": {"team": "core"},
                "redact_secrets": True,
                "memory_instructions": "Keep dates.",
                "memory_exclude": False,
            },
        )
        self.assertEqual((full.headers["Prefer"], full.headers["Idempotency-Key"]), ("wait=5", "key-1"))

    def test_waits_for_memories_and_names_their_language(self) -> None:
        changes = [{"event": "added", "id": "distill:ent_1:f", "kind": "event", "text": "Ships.", "status": "confirmed"}]
        receipt = {**self.RECEIPT, "memory": {"state": "ready", "count": 1}, "memory_changes": changes}
        self.server.route("POST", "/v2/spaces/spc_x/ingest", {"status": 202, "json": receipt})
        self.server.route(
            "GET", "/v2/entries/ent_1/processing", {"json": {"entry_id": "ent_1", "memory_changes": changes}}
        )
        mb = self.client()
        got = mb.conversations.add(
            self.MESSAGES, session_id="s", space="spc_x", memory_output_language="zh-CN", wait=5, wait_for_memories=20
        )
        self.assertEqual(got["memory_changes"], changes)
        sent = self.server.to("POST", "/v2/spaces/spc_x/ingest")[0]
        self.assertEqual(json.loads(sent.body)["memory_output_language"], "zh-CN")
        self.assertEqual(sent.headers["Prefer"], "wait=20; for=memories")
        self.assertEqual(mb.entries.memory_changes("ent_1"), changes)
        self.assertEqual(self.server.to("GET", "/v2/entries/ent_1/processing")[0].query, {"include": "memory_changes"})

    def test_search_with_output_memories_returns_the_statements(self) -> None:
        memories = [{"id": "distill:ent_1:f", "kind": "event", "text": "Ships.", "entry_id": "ent_1"}]
        self.server.route(
            "POST", "/v2/retrieval/search", {"json": {"data": [], "memories": memories, "trace_id": "t", "partial": False}}
        )
        found = self.client().search("when do we ship", output="memories")
        self.assertEqual(list(found), memories)
        self.assertEqual(found.trace_id, "t")
        self.assertFalse(found.partial)
        self.assertEqual(json.loads(self.server.to("POST", "/v2/retrieval/search")[0].body)["output"], "memories")

    def test_space_id_is_another_spelling_of_space(self) -> None:
        self.server.route("PUT", "/v2/spaces/spc_a/files", {"status": 201, "json": {"entry": {"id": "ent_1"}, "version_id": "v"}})
        self.server.route("POST", "/v2/retrieval/search", {"json": {"data": []}})
        mb = self.client()
        mb.files.write("/a.md", "a", space_id="spc_a")
        self.assertEqual(len(self.server.to("PUT", "/v2/spaces/spc_a/files")), 1)
        mb.search("plan", space_id="spc_b")
        mb.search("plan", space_ids=["spc_c", "spc_d"])
        sent = [json.loads(r.body)["space_ids"] for r in self.server.to("POST", "/v2/retrieval/search")]
        self.assertEqual(sent, [["spc_b"], ["spc_c", "spc_d"]])
        Mirabase(api_key="mb_live_test", base_url=self.server.url, space_id="spc_p").search("plan")
        self.assertEqual(json.loads(self.server.to("POST", "/v2/retrieval/search")[-1].body)["space_ids"], ["spc_p"])

    def test_two_spellings_that_disagree_raise_before_any_request(self) -> None:
        mb = self.client()
        with self.assertRaises(MirabaseConfigError) as caught:
            mb.files.write("/a.md", "a", space="spc_a", space_id="spc_b")
        self.assertEqual(caught.exception.code, "conflicting_space")
        with self.assertRaises(MirabaseConfigError) as caught:
            mb.search("plan", spaces=["spc_a"], space_ids=["spc_b"])
        self.assertEqual(caught.exception.code, "conflicting_spaces")
        self.assertEqual(self.server.to("PUT", "/v2/spaces/spc_a/files"), [])

    def test_the_session_id_is_required_and_the_async_client_has_it(self) -> None:
        with self.assertRaises(TypeError):
            self.client().conversations.add(self.MESSAGES)  # type: ignore[call-arg]
        self.server.route("POST", "/v2/spaces/spc_x/ingest", {"status": 202, "json": self.RECEIPT})

        async def run() -> None:
            mb = self.client_async(space="spc_x")
            self.assertEqual(await mb.conversations.add(self.MESSAGES, session_id="s"), self.RECEIPT)

        asyncio.run(run())


class SearchMetadata(Base):
    def test_hits_are_a_list_that_also_says_whether_it_is_complete(self) -> None:
        hits = [{"entry_id": "e1"}, {"entry_id": "e2"}]
        self.server.queue("POST", "/v2/retrieval/search", {"json": {"data": hits, "trace_id": "trc_1", "partial": True}})
        self.server.route("POST", "/v2/retrieval/search", {"json": {"data": []}})
        found = self.client().search("q")
        self.assertIsInstance(found, SearchHits)
        self.assertIsInstance(found, list)
        self.assertEqual(found, hits)
        self.assertEqual((len(found), found[0], found[-1:]), (2, hits[0], hits[1:]))
        self.assertEqual(json.loads(json.dumps(found)), hits)
        self.assertEqual((found.trace_id, found.partial), ("trc_1", True))
        self.assertIsNone(found.pending_processing)
        empty = self.client().search("q")
        self.assertEqual((empty, empty.trace_id, empty.partial), ([], None, False))
        self.assertFalse(empty)

    def test_pending_processing_comes_back_when_the_response_has_it(self) -> None:
        pending = {"entries": 2}
        self.server.route(
            "POST",
            "/v2/retrieval/search",
            {"json": {"data": [{"entry_id": "e1"}], "trace_id": "trc_1", "partial": False, "pending_processing": pending}},
        )
        found = self.client().search("q")
        self.assertEqual(found.pending_processing, pending)
        self.assertEqual(json.loads(json.dumps(found)), [{"entry_id": "e1"}])

        async def run() -> None:
            self.assertEqual((await self.client_async().search("q")).pending_processing, pending)

        asyncio.run(run())

    def test_the_async_client_returns_the_same(self) -> None:
        self.server.route("POST", "/v2/retrieval/search", {"json": {"data": [], "trace_id": "trc_2", "partial": False}})

        async def run() -> None:
            found = await self.client_async().search("q")
            self.assertEqual((found, found.trace_id, found.partial), ([], "trc_2", False))

        asyncio.run(run())


class RetrievalArguments(Base):
    FIRST = {"search": "query", "context": "task", "answer": "question"}

    def setUp(self) -> None:
        super().setUp()
        self.server.route("POST", "/v2/retrieval/search", {"json": {"data": []}})
        self.server.route("POST", "/v2/retrieval/context", {"json": {"pack_id": "pack_1", "items": []}})
        self.server.route("POST", "/v2/retrieval/answer", {"json": {"status": "answered", "answer": "a", "citations": []}})

    def body(self, route: str) -> dict:
        return json.loads(self.server.to("POST", f"/v2/retrieval/{route}")[-1].body)

    def test_a_misspelt_keyword_fails_before_anything_is_sent(self) -> None:
        mb = self.client()
        for call in (
            lambda: mb.search("q", limt=5),
            lambda: mb.context("t", budget_token=2000),
            lambda: mb.answer("w", output_lang="en"),
            lambda: mb.answer.stream("w", teir="fast"),
        ):
            with self.assertRaises(TypeError):
                call()

        async def run() -> None:
            with self.assertRaises(TypeError):
                await self.client_async().search("q", limt=5)

        asyncio.run(run())
        self.assertEqual(self.server.requests, [])

    def test_every_field_of_the_request_models_is_a_keyword(self) -> None:
        models = {"search": types.SearchRequest, "context": types.ContextRequest, "answer": types.AnswerRequest}
        mb = self.client()
        for name, model in models.items():
            accepted = set(inspect.signature(type(getattr(mb, name)).__call__).parameters)
            self.assertGreater(len(model.__annotations__), 5)
            self.assertEqual(set(model.__annotations__) - accepted, set(), name)
            self.assertIn(self.FIRST[name], accepted)
        stream = set(inspect.signature(type(mb.answer).stream).parameters)
        self.assertEqual(set(types.AnswerRequest.__annotations__) - stream, {"stream"})

    def test_the_keywords_reach_the_request(self) -> None:
        mb = self.client()
        narrowing = {"source_types": ["file"]}
        moment = {"reference_time": "2026-11-17T09:00:00Z", "timezone": "Asia/Singapore"}
        mb.search("q", path="/notes", include=["memory"], limit=5, filter=narrowing, **moment)
        self.assertEqual(
            self.body("search"),
            {"query": "q", "path": "/notes", "include": ["memory"], "limit": 5, "filter": narrowing, **moment},
        )
        shared = {"purpose": "research", "weights": {"knowledge": 1}, "tier": "deep", "budget_tokens": 2000, "filter": narrowing}
        mb.context("t", have_memory_etag="etag_1", render="text", **shared, **moment)
        self.assertEqual(
            self.body("context"), {"task": "t", "have_memory_etag": "etag_1", "render": "text", **shared, **moment}
        )
        turns = [{"role": "user", "content": "hi"}]
        mb.answer("w", history=turns, output_language="zh", include=["evidence"], **shared, **moment)
        self.assertEqual(
            self.body("answer"),
            {"question": "w", "history": turns, "output_language": "zh", "include": ["evidence"], **shared, **moment},
        )

    def test_space_ids_is_another_spelling_of_spaces(self) -> None:
        self.client().search("q", space_ids=["spc_y"])
        self.assertEqual(self.body("search"), {"query": "q", "space_ids": ["spc_y"]})
        self.client().space("spc_x").context("t", space_ids=["spc_y"])
        self.assertEqual(self.body("context"), {"task": "t", "space_ids": ["spc_y"]})
        # Two spellings that disagree are refused; the same value is fine.
        with self.assertRaises(MirabaseConfigError):
            self.client().answer("w", spaces=["spc_z"], space_ids=["spc_y"])
        self.client().answer("w", spaces=["spc_z"], space_ids=["spc_z"])
        self.assertEqual(self.body("answer"), {"question": "w", "space_ids": ["spc_z"]})


class AsyncLifecycle(Base):
    def test_async_with_and_aclose_drop_the_idle_connections(self) -> None:
        self.server.route("GET", "/v2/whoami", {"json": {"tenant_id": "t"}})

        async def run() -> None:
            async with self.client_async() as mb:
                self.assertIsInstance(mb, AsyncMirabase)
                await mb.whoami()
                await mb.whoami()
            # Closed on the way out: the next call opens a new connection, and the client still works.
            await mb.whoami()
            await mb.aclose()
            await mb.aclose()
            await mb.whoami()

        asyncio.run(run())
        ports = [request.peer[1] for request in self.server.to("GET", "/v2/whoami")]
        self.assertEqual(ports[0], ports[1])
        self.assertEqual(len(set(ports)), 3)


if __name__ == "__main__":
    unittest.main()
