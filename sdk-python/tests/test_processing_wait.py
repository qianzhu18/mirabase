from __future__ import annotations

import asyncio
import unittest

from fake_server import FakeServer
from mirabase import AsyncMirabase, Mirabase, MirabaseError


def entry(stage: str, done: int) -> dict:
    searchable = stage in ("enriching", "ready")
    body = {
        "entry_id": "ent_1",
        "version_id": "ver_1",
        "status": "published" if searchable else "processing",
        "knowledge_state": "indexed" if searchable else "readable",
        "stage": stage,
        "progress": {"done": done, "total": 3},
    }
    if stage == "queued":
        body["queue"] = {"position": 4, "waited_seconds": 2, "waiting_for": "capacity"}
    return body


def space(queued: int, processing: int, searchable: int, ready: int) -> dict:
    return {
        "space_id": "spc_1",
        "counts": {"queued": queued, "processing": processing, "searchable": searchable, "ready": ready, "failed": 0},
        "stages": {"queued": queued, "extracting": processing, "indexing": 0, "enriching": searchable},
        "waiting_for_capacity": queued > 0,
        "memory": {"pending": searchable, "files": "index_only"},
        "as_of": "2026-11-17T08:00:00Z",
    }


class ProcessingWait(unittest.TestCase):
    def setUp(self) -> None:
        self.server = FakeServer()
        self.addCleanup(self.server.stop)
        self.sleeps: list[float] = []

    def client(self) -> Mirabase:
        return Mirabase(api_key="mb_live_test", base_url=self.server.url, sleep=self.sleeps.append)

    def test_entry_wait_until_stops_once_searchable_and_reports_every_status(self) -> None:
        path = "/v2/entries/ent_1/processing"
        self.server.queue("GET", path, {"json": entry("queued", 0)}).queue(
            "GET", path, {"json": entry("indexing", 1)}
        ).route("GET", path, {"json": entry("enriching", 3)})
        seen: list[str] = []
        status = self.client().entries.wait_until("ent_1", on_progress=lambda s: seen.append(s["stage"]))
        self.assertEqual(status["stage"], "enriching")
        self.assertEqual(seen, ["queued", "indexing", "enriching"])
        self.assertEqual(self.sleeps, [1.0, 1.5])

    def test_entry_wait_until_ready_returns_a_failure_instead_of_raising(self) -> None:
        self.server.queue("GET", "/v2/entries/ent_1/processing", {"json": entry("enriching", 3)}).route(
            "GET", "/v2/entries/ent_1/processing", {"json": entry("ready", 3)}
        )
        self.assertEqual(self.client().entries.wait_until("ent_1", until="ready")["stage"], "ready")
        failed = {**entry("failed", 0), "entry_id": "ent_2", "status": "failed"}
        self.server.route("GET", "/v2/entries/ent_2/processing", {"json": failed})
        self.assertEqual(self.client().entries.wait_until("ent_2", until="ready")["stage"], "failed")

    def test_entry_wait_until_gives_up_with_wait_timeout(self) -> None:
        self.server.route("GET", "/v2/entries/ent_1/processing", {"json": entry("queued", 0)})
        with self.assertRaises(MirabaseError) as caught:
            self.client().entries.wait_until("ent_1", timeout=0)
        self.assertEqual(caught.exception.code, "wait_timeout")
        self.assertTrue(caught.exception.retryable)

    def test_space_processing_and_wait_until_follow_the_counts(self) -> None:
        path = "/v2/spaces/spc_1/processing"
        self.server.queue("GET", path, {"json": space(10, 4, 2, 0)}).queue(
            "GET", path, {"json": space(0, 0, 14, 2)}
        ).route("GET", path, {"json": space(0, 0, 0, 16)})
        mb = self.client()
        self.assertEqual(mb.spaces.processing(space="spc_1")["counts"]["queued"], 10)
        self.assertEqual(mb.spaces.wait_until(space="spc_1")["counts"]["searchable"], 14)
        self.assertEqual(mb.spaces.wait_until(space="spc_1", until="ready")["counts"]["ready"], 16)
        self.assertEqual(len(self.server.to("GET", path)), 3)

    def test_async_client_waits_the_same_way(self) -> None:
        self.server.route("GET", "/v2/spaces/spc_1/processing", {"json": space(0, 0, 0, 3)})

        async def run() -> dict:
            async with AsyncMirabase(api_key="mb_live_test", base_url=self.server.url) as mb:
                return await mb.spaces.wait_until(space="spc_1", until="ready")

        self.assertEqual(asyncio.run(run())["counts"]["ready"], 3)


if __name__ == "__main__":
    unittest.main()
