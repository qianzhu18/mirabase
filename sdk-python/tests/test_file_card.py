"""The File Card: ``files.card`` by path, ``entries.card`` by id."""

from __future__ import annotations

import unittest

from fake_server import FakeServer
from mirabase import Mirabase

CARD = {
    "entry_id": "ent_1",
    "version_id": "ver_1",
    "space_id": "spc_1",
    "title": "design.md",
    "path": "/docs/design.md",
    "media_type": "text/markdown",
    "summary": "Cache TTL.",
    "outline": [{"level": 1, "title": "Design", "anchor": {"char_start": 0}}],
    "key_facts": [],
    "table": None,
    "related": [],
    "state": {"knowledge": "indexed", "memory": "none", "summary": "ready", "outline": "recorded", "card_complete": True},
}


class FileCard(unittest.TestCase):
    def setUp(self) -> None:
        self.server = FakeServer()
        self.addCleanup(self.server.stop)

    def test_card_by_path_and_by_id(self) -> None:
        self.server.route("GET", "/v2/spaces/spc_1/files/card", {"json": CARD})
        self.server.route("GET", "/v2/entries/ent_1/card", {"json": CARD})
        client = Mirabase(api_key="mb_live_test", base_url=self.server.url, sleep=lambda _: None)
        self.assertEqual(client.files.card("/docs/design.md", space="spc_1"), CARD)
        self.assertEqual(self.server.to("GET", "/v2/spaces/spc_1/files/card")[0].query["path"], "/docs/design.md")
        self.assertEqual(client.entries.card("ent_1")["outline"][0]["anchor"]["char_start"], 0)


if __name__ == "__main__":
    unittest.main()
