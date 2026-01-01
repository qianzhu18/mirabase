from __future__ import annotations

import asyncio
import json
import unittest
from typing import Any

from fake_server import FakeServer, Recorded, api_error
from mirabase import (
    AsyncMirabase,
    AsyncProcessing,
    Mirabase,
    MirabaseNotFoundError,
    Processing,
    ProcessingError,
    ProcessingTimeout,
)
from mirabase._processing import PROCESSING_BACKOFF, processing_backoff

STATUS_PATH = "/v2/versions/ver_1/status"
BATCH_PATH = "/v2/versions/batch-status"
TERMINAL = {"processed", "no_content", "failed", "discarded", "superseded"}


def status(state: str, version_id: str = "ver_1", **extra: Any) -> dict[str, Any]:
    body: dict[str, Any] = {
        "entry_id": "ent_1",
        "version_id": version_id,
        "state": state,
        "searchable": state in ("searchable", "processed"),
        "is_current": state in ("searchable", "processed"),
        "degraded": False,
        "attempt": 1,
        "terminal": state in TERMINAL,
        "status_url": f"/v2/versions/{version_id}/status",
    }
    body.update(extra)
    return body


def requested(request: Recorded) -> list[str]:
    return json.loads(request.body)["version_ids"]


def answer_all(state: str):
    return lambda request: {"json": {"data": [status(state, version_id) for version_id in requested(request)]}}


class Clock:
    """The fake clock: ``sleep`` records the delay and moves time on by it."""

    def __init__(self) -> None:
        self.now = 1000.0
        self.sleeps: list[float] = []
        self.jitter = 0.5

    def sleep(self, seconds: float) -> None:
        self.sleeps.append(seconds)
        self.now += seconds


class ProcessingTestCase(unittest.TestCase):
    def setUp(self) -> None:
        self.server = FakeServer()
        self.addCleanup(self.server.stop)
        self.clock = Clock()
        self.client = Mirabase(api_key="mb_live_test", base_url=self.server.url, sleep=lambda _: None)
        self.addCleanup(self.client.close)

    def processing(self) -> Processing:
        return Processing(
            self.client, sleep=self.clock.sleep, monotonic=lambda: self.clock.now, random=lambda: self.clock.jitter
        )


class Wait(ProcessingTestCase):
    def test_a_receipt_that_already_satisfies_until_returns_without_a_request(self) -> None:
        done = status("processed")
        self.assertIs(self.processing().wait({"version_id": "ver_1", "status": done}), done)
        searchable = status("searchable")
        result = self.processing().wait({"version_id": "ver_1", "status": searchable}, until="searchable")
        self.assertIs(result, searchable)
        self.assertEqual(self.server.requests, [])
        self.assertEqual(self.clock.sleeps, [])

    def test_a_bare_id_is_polled_at_once_then_on_the_backoff_schedule(self) -> None:
        for _ in range(6):
            self.server.queue("GET", STATUS_PATH, {"json": status("accepted")})
        self.server.route("GET", STATUS_PATH, {"json": status("processed")})
        self.clock.jitter = 0.0
        self.assertEqual(self.processing().wait("ver_1")["state"], "processed")
        self.assertEqual(len(self.server.to("GET", STATUS_PATH)), 7)
        expected = [0.4, 0.8, 1.6, 3.2, 4.0, 4.0]
        self.assertEqual(len(self.clock.sleeps), len(expected))
        for got, want in zip(self.clock.sleeps, expected):
            self.assertAlmostEqual(got, want)

    def test_a_pending_receipt_waits_the_first_step_before_the_first_poll(self) -> None:
        self.server.route("GET", STATUS_PATH, {"json": status("searchable")})
        self.clock.jitter = 0.999
        receipt = {"version_id": "ver_1", "status": status("accepted")}
        self.assertEqual(self.processing().wait(receipt, until="searchable")["state"], "searchable")
        self.assertEqual(len(self.server.to("GET", STATUS_PATH)), 1)
        self.assertEqual(len(self.clock.sleeps), 1)
        self.assertAlmostEqual(self.clock.sleeps[0], 0.5 * (0.8 + 0.4 * 0.999))

    def test_searchable_does_not_satisfy_processed(self) -> None:
        self.server.queue("GET", STATUS_PATH, {"json": status("searchable")}).route(
            "GET", STATUS_PATH, {"json": status("processed")}
        )
        self.assertEqual(self.processing().wait("ver_1")["state"], "processed")
        self.assertEqual(len(self.server.to("GET", STATUS_PATH)), 2)

    def test_jitter_stays_within_twenty_percent_of_each_step(self) -> None:
        self.assertEqual(PROCESSING_BACKOFF, (0.5, 1.0, 2.0, 4.0, 5.0))
        for step in (0, 1, 2, 3, 4, 5, 50):
            base = PROCESSING_BACKOFF[min(step, 4)]
            for value in (0.0, 0.25, 0.5, 0.75, 0.999999):
                delay = processing_backoff(step, lambda: value)
                self.assertGreaterEqual(delay, base * 0.8)
                self.assertLess(delay, base * 1.2)
            self.assertAlmostEqual(processing_backoff(step, lambda: 0.5), base)

    def test_retry_after_on_429_and_503_replaces_the_step_and_the_transport_does_not_retry(self) -> None:
        self.server.queue("GET", STATUS_PATH, {**api_error(429, "rate_limited"), "headers": {"Retry-After": "7"}})
        self.server.queue("GET", STATUS_PATH, {**api_error(503, "unavailable"), "headers": {"Retry-After": "3"}})
        self.server.queue("GET", STATUS_PATH, api_error(500, "internal_error"))
        self.server.route("GET", STATUS_PATH, {"json": status("processed")})
        self.assertEqual(self.processing().wait("ver_1")["state"], "processed")
        self.assertEqual(len(self.server.to("GET", STATUS_PATH)), 4)
        self.assertEqual(self.clock.sleeps, [7.0, 3.0, 2.0])

    def test_each_terminal_failure_raises_processing_error_with_the_last_status(self) -> None:
        cases = [
            ("failed", {"error": {"code": "parse_failed", "message": "bad PDF"}, "retryable": True}),
            ("discarded", {"error": {"code": "parse_failed", "message": "bad edit"}}),
            ("superseded", {"successor_version_id": "ver_2"}),
            ("no_content", {}),
        ]
        for state, extra in cases:
            with self.subTest(state=state):
                self.server.requests.clear()
                last = status(state, **extra)
                self.server.queue("GET", STATUS_PATH, {"json": status("accepted")})
                self.server.queue("GET", STATUS_PATH, {"json": last})
                with self.assertRaises(ProcessingError) as caught:
                    self.processing().wait("ver_1")
                error = caught.exception
                self.assertEqual(error.code, f"processing_{state}")
                self.assertEqual(error.state, state)
                self.assertEqual(error.version_id, "ver_1")
                self.assertEqual(error.last_status, last)
                self.assertIsNone(error.statuses)
                self.assertEqual(error.retryable, state == "failed")
                self.assertEqual(error.action, "reprocess" if state == "failed" else None)
                if state == "superseded":
                    self.assertIn("ver_2", str(error))

    def test_a_failure_in_the_receipt_raises_without_a_request(self) -> None:
        receipt = {"version_id": "ver_1", "status": status("failed", retryable=False)}
        with self.assertRaises(ProcessingError) as caught:
            self.processing().wait(receipt, until="searchable")
        self.assertFalse(caught.exception.retryable)
        self.assertEqual(self.server.requests, [])

    def test_allow_no_content_returns_it(self) -> None:
        self.server.route("GET", STATUS_PATH, {"json": status("no_content")})
        result = self.processing().wait("ver_1", until="searchable", allow_no_content=True)
        self.assertEqual(result["state"], "no_content")

    def test_an_unknown_terminal_state_raises(self) -> None:
        self.server.route("GET", STATUS_PATH, {"json": {**status("accepted"), "state": "quarantined", "terminal": True}})
        with self.assertRaises(ProcessingError) as caught:
            self.processing().wait("ver_1")
        self.assertEqual(caught.exception.code, "processing_quarantined")

    def test_timeout_raises_processing_timeout_with_the_last_status(self) -> None:
        pending = status("accepted", attempt=2)
        self.server.route("GET", STATUS_PATH, {"json": pending})
        with self.assertRaises(ProcessingTimeout) as caught:
            self.processing().wait("ver_1", timeout=4)
        error = caught.exception
        self.assertEqual(error.code, "wait_timeout")
        self.assertTrue(error.retryable)
        self.assertEqual(error.version_id, "ver_1")
        self.assertEqual(error.last_status, pending)
        self.assertEqual(error.operation, "Versions_status")
        self.assertEqual(self.clock.sleeps, [0.5, 1.0, 2.0, 0.5])
        self.assertEqual(len(self.server.to("GET", STATUS_PATH)), 5)

    def test_timeout_before_any_status_was_read_carries_none(self) -> None:
        self.server.route("GET", STATUS_PATH, api_error(503, "unavailable"))
        with self.assertRaises(ProcessingTimeout) as caught:
            self.processing().wait("ver_1", timeout=1)
        self.assertIsNone(caught.exception.last_status)

    def test_a_version_that_does_not_exist_raises_not_found(self) -> None:
        self.server.route("GET", STATUS_PATH, api_error(404, "not_found"))
        with self.assertRaises(MirabaseNotFoundError):
            self.processing().wait("ver_1")
        self.assertEqual(len(self.server.to("GET", STATUS_PATH)), 1)

    def test_other_client_errors_are_raised_as_they_are(self) -> None:
        self.server.route("GET", STATUS_PATH, api_error(403, "forbidden"))
        with self.assertRaises(Exception) as caught:
            self.processing().wait("ver_1")
        self.assertEqual(getattr(caught.exception, "code", None), "forbidden")

    def test_a_receipt_without_version_id_is_refused_before_anything_is_sent(self) -> None:
        with self.assertRaises(Exception) as caught:
            self.processing().wait({"job_id": "job_1"})
        self.assertEqual(getattr(caught.exception, "code", None), "missing_version_id")
        self.assertEqual(self.server.requests, [])


class WaitAll(ProcessingTestCase):
    @staticmethod
    def ids(count: int) -> list[str]:
        return [f"ver_{index:03d}" for index in range(count)]

    def test_groups_pending_versions_100_a_request_and_keeps_the_order(self) -> None:
        self.server.route("POST", BATCH_PATH, answer_all("processed"))
        ids = self.ids(250)
        result = self.processing().wait_all(ids)
        self.assertEqual([item["version_id"] for item in result], ids)
        self.assertEqual([len(requested(request)) for request in self.server.to("POST", BATCH_PATH)], [100, 100, 50])
        self.assertEqual(self.clock.sleeps, [])

    def test_asks_only_for_what_is_pending_and_each_id_once(self) -> None:
        rounds: list[int] = []

        def reply(request: Recorded) -> dict[str, Any]:
            rounds.append(1)
            first = len(rounds) == 1
            return {
                "json": {
                    "data": [
                        status("accepted" if first and version_id == "ver_c" else "processed", version_id)
                        for version_id in requested(request)
                    ]
                }
            }

        self.server.route("POST", BATCH_PATH, reply)
        writes = [{"version_id": "ver_a", "status": status("processed", "ver_a")}, "ver_b", "ver_c", {"version_id": "ver_b"}]
        result = self.processing().wait_all(writes)
        self.assertEqual([item["version_id"] for item in result], ["ver_a", "ver_b", "ver_c", "ver_b"])
        self.assertEqual(
            [requested(request) for request in self.server.to("POST", BATCH_PATH)], [["ver_b", "ver_c"], ["ver_c"]]
        )
        self.assertEqual(len(self.clock.sleeps), 1)

    def test_a_version_not_found_raises_not_found(self) -> None:
        def reply(request: Recorded) -> dict[str, Any]:
            return {
                "json": {
                    "data": [
                        {"version_id": version_id, "error": {"code": "not_found"}}
                        if version_id == "ver_gone"
                        else status("processed", version_id)
                        for version_id in requested(request)
                    ]
                }
            }

        self.server.route("POST", BATCH_PATH, reply)
        with self.assertRaises(MirabaseNotFoundError) as caught:
            self.processing().wait_all(["ver_a", "ver_gone"])
        self.assertEqual(caught.exception.status, 404)
        self.assertEqual(caught.exception.operation, "Versions_batchStatus")
        self.assertIn("ver_gone", str(caught.exception))

    def test_a_failed_version_raises_with_every_status_known(self) -> None:
        def reply(request: Recorded) -> dict[str, Any]:
            return {
                "json": {
                    "data": [
                        status("failed", version_id, error={"code": "x", "message": "y"})
                        if version_id == "ver_b"
                        else status("accepted", version_id)
                        for version_id in requested(request)
                    ]
                }
            }

        self.server.route("POST", BATCH_PATH, reply)
        with self.assertRaises(ProcessingError) as caught:
            self.processing().wait_all(["ver_a", "ver_b"])
        self.assertEqual(caught.exception.version_id, "ver_b")
        self.assertEqual(caught.exception.operation, "Versions_batchStatus")
        self.assertEqual([item and item["state"] for item in caught.exception.statuses or []], ["accepted", "failed"])

    def test_a_429_on_a_later_group_keeps_the_earlier_group(self) -> None:
        calls: list[int] = []

        def reply(request: Recorded) -> dict[str, Any]:
            calls.append(1)
            if len(calls) == 2:
                return {**api_error(429, "rate_limited"), "headers": {"Retry-After": "2"}}
            return answer_all("processed")(request)

        self.server.route("POST", BATCH_PATH, reply)
        self.assertEqual(len(self.processing().wait_all(self.ids(150))), 150)
        self.assertEqual([len(requested(request)) for request in self.server.to("POST", BATCH_PATH)], [100, 50, 50])
        self.assertEqual(self.clock.sleeps, [2.0])

    def test_timeout_names_the_first_write_still_pending(self) -> None:
        def reply(request: Recorded) -> dict[str, Any]:
            return {
                "json": {
                    "data": [
                        status("processed" if version_id == "ver_a" else "searchable", version_id)
                        for version_id in requested(request)
                    ]
                }
            }

        self.server.route("POST", BATCH_PATH, reply)
        with self.assertRaises(ProcessingTimeout) as caught:
            self.processing().wait_all(["ver_a", "ver_b"], timeout=0.1)
        error = caught.exception
        self.assertEqual(error.version_id, "ver_b")
        self.assertEqual((error.last_status or {}).get("state"), "searchable")
        self.assertEqual([item and item["state"] for item in error.statuses or []], ["processed", "searchable"])

    def test_until_searchable_settles_on_searchable(self) -> None:
        self.server.route("POST", BATCH_PATH, answer_all("searchable"))
        result = self.processing().wait_all(["ver_a", "ver_b"], until="searchable")
        self.assertEqual([item["state"] for item in result], ["searchable", "searchable"])

    def test_no_writes_resolve_to_no_statuses(self) -> None:
        self.assertEqual(self.processing().wait_all([]), [])
        self.assertEqual(self.server.requests, [])


class StatusReads(ProcessingTestCase):
    def test_status_and_batch_status_through_the_client(self) -> None:
        self.server.route("GET", STATUS_PATH, {"json": status("searchable")})

        def reply(request: Recorded) -> dict[str, Any]:
            return {
                "json": {
                    "data": [
                        {"version_id": version_id, "error": {"code": "not_found"}}
                        if version_id == "ver_x"
                        else status("processed", version_id)
                        for version_id in requested(request)
                    ]
                }
            }

        self.server.route("POST", BATCH_PATH, reply)
        self.assertEqual(self.client.processing.status("ver_1")["state"], "searchable")
        ids = [f"ver_{index}" for index in range(149)] + ["ver_x"]
        results = self.client.processing.batch_status(ids)
        self.assertEqual([item["version_id"] for item in results], ids)
        self.assertEqual(results[149], {"version_id": "ver_x", "error": {"code": "not_found"}})
        self.assertEqual([len(requested(request)) for request in self.server.to("POST", BATCH_PATH)], [100, 50])
        self.assertEqual(self.client.processing.batch_status([]), [])

    def test_the_client_waits_on_a_files_write_receipt_with_its_own_sleep(self) -> None:
        self.server.with_default_space().route(
            "PUT",
            "/v2/spaces/spc_default/files",
            {"json": {"entry": {"id": "ent_1"}, "version_id": "ver_1", "version_created": True, "status": status("accepted")}},
        )
        self.server.route("GET", STATUS_PATH, {"json": status("processed")})
        waited: list[float] = []
        client = Mirabase(api_key="mb_live_test", base_url=self.server.url, sleep=waited.append)
        self.addCleanup(client.close)
        receipt = client.files.write("/a.md", "hello")
        self.assertEqual(client.processing.wait(receipt)["state"], "processed")
        self.assertEqual(len(waited), 1)
        self.assertTrue(0.4 <= waited[0] < 0.6)


class AsyncWait(ProcessingTestCase):
    def async_processing(self, sleep: Any) -> AsyncProcessing:
        return AsyncProcessing(self.processing(), sleep=sleep)

    def test_async_wait_and_wait_all_follow_the_same_steps(self) -> None:
        self.server.queue("GET", STATUS_PATH, {"json": status("accepted")})
        self.server.route("GET", STATUS_PATH, {"json": status("processed")})
        self.server.route("POST", BATCH_PATH, answer_all("processed"))
        slept: list[float] = []

        async def sleep(seconds: float) -> None:
            slept.append(seconds)

        async def run() -> tuple[Any, Any]:
            processing = self.async_processing(sleep)
            return await processing.wait("ver_1"), await processing.wait_all(["ver_a", "ver_b"])

        single, many = asyncio.run(run())
        self.assertEqual(single["state"], "processed")
        self.assertEqual([item["version_id"] for item in many], ["ver_a", "ver_b"])
        self.assertEqual(len(slept), 1)
        self.assertAlmostEqual(slept[0], 0.5)

    def test_async_timeout_and_errors_are_the_same_classes(self) -> None:
        self.server.route("GET", STATUS_PATH, {"json": status("accepted")})

        async def sleep(seconds: float) -> None:
            self.clock.now += seconds

        async def run() -> None:
            await self.async_processing(sleep).wait("ver_1", timeout=2)

        with self.assertRaises(ProcessingTimeout):
            asyncio.run(run())

    def test_cancelling_the_task_stops_the_wait(self) -> None:
        self.server.route("GET", STATUS_PATH, {"json": status("accepted")})

        async def run() -> int:
            # Real sleeps on the event loop: the first is 0.5 s, so the task is parked in it when cancelled.
            task = asyncio.ensure_future(AsyncProcessing(self.client.processing).wait("ver_1"))
            for _ in range(200):
                await asyncio.sleep(0.01)
                if self.server.to("GET", STATUS_PATH):
                    break
            await asyncio.sleep(0.05)
            task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await task
            return len(self.server.to("GET", STATUS_PATH))

        self.assertEqual(asyncio.run(run()), 1)

    def test_async_mirabase_exposes_processing(self) -> None:
        self.server.route("GET", STATUS_PATH, {"json": status("processed")})

        async def run() -> Any:
            async with AsyncMirabase(api_key="mb_live_test", base_url=self.server.url) as mb:
                self.assertIsInstance(mb.processing, AsyncProcessing)
                return await mb.processing.wait("ver_1")

        self.assertEqual(asyncio.run(run())["state"], "processed")


if __name__ == "__main__":
    unittest.main()
