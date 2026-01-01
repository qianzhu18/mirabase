"""Relations between memories and the profile: what each call sends, against the fake server."""

from __future__ import annotations

import asyncio
import json
import unittest
from urllib.parse import quote

from fake_server import FakeServer
from mirabase import AsyncMirabase, Mirabase

ID = "distill:ent_a1:f3"
RELATED = f"/v2/memories/{quote(ID, safe='')}/related"
GRAPH = "/v2/spaces/spc_1/memory/graph"
EMPTY = {"nodes": [], "edges": [], "truncated": False}


class MemoryGraph(unittest.TestCase):
    def setUp(self) -> None:
        self.server = FakeServer()
        self.addCleanup(self.server.stop)

    def client(self) -> Mirabase:
        return Mirabase(api_key="mb_live_test", base_url=self.server.url, space="spc_1", sleep=lambda _seconds: None)

    def test_related_sends_the_filters_as_one_query(self) -> None:
        self.server.route("GET", RELATED, {"json": {"memory_id": ID, "data": [], "has_more": False}})
        page = self.client().memories.related(ID, relations=["updates", "supports"], depth=2, limit=10, evidence=True)
        self.assertEqual(page, {"memory_id": ID, "data": [], "has_more": False})
        self.client().memories.related(ID)
        first, second = self.server.to("GET", RELATED)
        self.assertEqual(first.query, {"relation": "updates,supports", "depth": "2", "limit": "10", "include": "evidence"})
        self.assertEqual(second.query, {})

    def test_graph_walks_from_ids_an_entity_and_a_search(self) -> None:
        self.server.route("POST", GRAPH, {"json": EMPTY})
        self.server.route(
            "POST", "/v2/retrieval/search", {"json": {"data": [], "memories": [{"id": "m1"}, {"id": "m1"}, {"id": "m2"}]}}
        )
        mb = self.client()
        mb.memory.graph(start={"memory_ids": [ID]}, depth=2, max_nodes=20, relations=["updates"], scope="project", evidence=True)
        mb.memory.graph(start={"entity": "Acme"})
        mb.memory.graph(start={"query": "the move"})
        self.assertEqual(
            [json.loads(request.body) for request in self.server.to("POST", GRAPH)],
            [
                {"start": {"memory_ids": [ID]}, "relations": ["updates"], "depth": 2, "max_nodes": 20, "scope": "project", "include": ["evidence"]},
                {"start": {"entity": "Acme"}},
                {"start": {"memory_ids": ["m1", "m2"]}},
            ],
        )
        self.assertEqual(
            json.loads(self.server.to("POST", "/v2/retrieval/search")[0].body),
            {"query": "the move", "output": "memories", "space_ids": ["spc_1"], "limit": 5},
        )

    def test_a_search_that_finds_nothing_asks_for_no_walk(self) -> None:
        self.server.route("POST", "/v2/retrieval/search", {"json": {"data": [], "memories": []}})
        self.assertEqual(self.client().memory.graph(start={"query": "nothing"}), EMPTY)
        self.assertEqual(self.server.to("POST", GRAPH), [])

    def test_profile_names_the_space_and_sends_its_options(self) -> None:
        profile = {"space_id": "spc_1", "scope": "project", "etag": '"pf1.x"', "tokens": 3, "sections": [], "truncated": False}
        self.server.route("GET", "/v2/spaces/spc_1/profile", {"json": profile})
        self.server.route("GET", "/v2/spaces/spc_2/profile", {"json": {**profile, "space_id": "spc_2"}})
        mb = self.client()
        self.assertEqual(mb.profile.get(), profile)
        mb.profile.get(sections=["preferences", "goals"], max_tokens=300, scope="agent", candidates=True)
        self.assertEqual(mb.profile.get(space="spc_2")["space_id"], "spc_2")
        first, second = self.server.to("GET", "/v2/spaces/spc_1/profile")
        self.assertEqual(first.query, {})
        self.assertEqual(second.query, {"scope": "agent", "sections": "preferences,goals", "max_tokens": "300", "include": "candidates"})

    def test_the_async_client_has_the_same_calls(self) -> None:
        self.server.route("GET", "/v2/spaces/spc_1/profile", {"json": {"space_id": "spc_1", "sections": []}})
        self.server.route("GET", RELATED, {"json": {"memory_id": ID, "data": [], "has_more": False}})

        async def run() -> None:
            async with AsyncMirabase(api_key="mb_live_test", base_url=self.server.url, space="spc_1") as mb:
                self.assertEqual((await mb.profile.get())["space_id"], "spc_1")
                self.assertEqual((await mb.memories.related(ID))["memory_id"], ID)

        asyncio.run(run())


if __name__ == "__main__":
    unittest.main()
