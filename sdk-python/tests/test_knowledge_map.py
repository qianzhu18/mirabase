"""The knowledge layer and the source dossier: what each call sends, against the fake server."""

from __future__ import annotations

import asyncio
import json
import unittest
from urllib.parse import quote

from fake_server import FakeServer, api_error
from mirabase import AsyncMirabase, Mirabase, MirabaseError

MAP = "/v2/spaces/spc_1/knowledge"
ITEMS = "/v2/spaces/spc_1/knowledge/items"
AGGREGATE = "/v2/spaces/spc_1/knowledge/tables/ent_t1/aggregate"
FACT = "fact:distill:ent_a1:ttl"
PAGE = {"data": [], "truncated": False, "tokens": 0}


class KnowledgeMap(unittest.TestCase):
    def setUp(self) -> None:
        self.server = FakeServer()
        self.addCleanup(self.server.stop)

    def client(self) -> Mirabase:
        return Mirabase(api_key="mb_live_test", base_url=self.server.url, space="spc_1", sleep=lambda _seconds: None)

    def test_map_reads_the_pinned_space_with_its_view_and_budget(self) -> None:
        body = {"space_id": "spc_1", "map_id": "km1.x", "truncated": False, "tokens": 10}
        self.server.route("GET", MAP, {"json": body})
        self.server.route("GET", "/v2/spaces/spc_2/knowledge", {"json": body})
        mb = self.client()
        self.assertEqual(mb.knowledge.map(view="full", budget_tokens=2000), body)
        mb.knowledge.map(space="spc_2")
        self.assertEqual(self.server.to("GET", MAP)[0].query, {"view": "full", "budget_tokens": "2000"})
        self.assertEqual(self.server.to("GET", "/v2/spaces/spc_2/knowledge")[0].query, {})

    def test_items_sends_the_literal_filters_and_search_sends_query(self) -> None:
        self.server.route("GET", ITEMS, {"json": PAGE})
        mb = self.client()
        mb.knowledge.items(
            type="attention:duplicate", q="ttl", figures=True, kind="fact", topic="kt_1", sort="recent", cursor="kc1.5.abc", limit=10, budget_tokens=500
        )
        mb.knowledge.search("cache ttl", type="table", limit=3)
        first, second = self.server.to("GET", ITEMS)
        self.assertEqual(
            first.query,
            {"type": "attention:duplicate", "q": "ttl", "figures": "true", "kind": "fact", "topic": "kt_1", "sort": "recent", "cursor": "kc1.5.abc", "limit": "10", "budget_tokens": "500"},
        )
        self.assertEqual(second.query, {"query": "cache ttl", "type": "table", "limit": "3"})

    def test_get_encodes_the_item_id_and_sends_the_evidence_view(self) -> None:
        path = f"/v2/knowledge/items/{quote(FACT, safe='')}"
        self.server.route("GET", path, {"json": {"id": FACT, "type": "fact", "truncated": False, "tokens": 5}})
        self.assertEqual(self.client().knowledge.get(FACT, view="evidence", window=50, budget_tokens=1000)["id"], FACT)
        self.assertEqual(self.server.to("GET", path)[0].query, {"view": "evidence", "window": "50", "budget_tokens": "1000"})

    def test_aggregate_posts_the_request_and_surfaces_table_not_computable(self) -> None:
        body = {"op": "sum", "column": "units", "filter": [{"column": "region", "equals": ["north"]}], "date": {"column": "date", "year": 2026}}
        self.server.route("POST", AGGREGATE, {"json": {"computed": True, "op": "sum", "value": "17", "rows_matched": 2, "rows_total": 3}})
        self.assertEqual(self.client().knowledge.aggregate("ent_t1", body)["value"], "17")  # type: ignore[arg-type]
        self.assertEqual(json.loads(self.server.to("POST", AGGREGATE)[0].body), body)
        refused = FakeServer()
        self.addCleanup(refused.stop)
        refused.route("POST", AGGREGATE, api_error(422, "table_not_computable", action="read_table_rows", field="column"))
        mb = Mirabase(api_key="mb_live_test", base_url=refused.url, space="spc_1", sleep=lambda _seconds: None)
        with self.assertRaises(MirabaseError) as raised:
            mb.knowledge.aggregate("ent_t1", {"op": "sum", "column": "region"})
        self.assertEqual(raised.exception.code, "table_not_computable")
        self.assertEqual(raised.exception.status, 422)

    def test_entries_and_files_read_the_dossier(self) -> None:
        dossier = {"entry_id": "ent_a1", "space_id": "spc_1", "version_id": "ver_1"}
        self.server.route("GET", "/v2/entries/ent_a1/dossier", {"json": dossier})
        self.server.route("GET", "/v2/spaces/spc_1/files/dossier", {"json": dossier})
        mb = self.client()
        self.assertEqual(mb.entries.dossier("ent_a1", days=7), dossier)
        self.assertEqual(mb.files.dossier("/design/cache.md"), dossier)
        self.assertEqual(self.server.to("GET", "/v2/entries/ent_a1/dossier")[0].query, {"days": "7"})
        self.assertEqual(self.server.to("GET", "/v2/spaces/spc_1/files/dossier")[0].query, {"path": "/design/cache.md"})

    def test_the_async_client_has_the_same_calls(self) -> None:
        self.server.route("GET", MAP, {"json": {"space_id": "spc_1", "map_id": "km1.x"}})
        self.server.route("GET", "/v2/entries/ent_a1/dossier", {"json": {"entry_id": "ent_a1"}})

        async def run() -> None:
            async with AsyncMirabase(api_key="mb_live_test", base_url=self.server.url, space="spc_1") as mb:
                self.assertEqual((await mb.knowledge.map())["map_id"], "km1.x")
                self.assertEqual((await mb.entries.dossier("ent_a1"))["entry_id"], "ent_a1")

        asyncio.run(run())


if __name__ == "__main__":
    unittest.main()
