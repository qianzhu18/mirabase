from __future__ import annotations

import asyncio
import json
import threading
import unittest

from fake_server import FakeServer, api_error
from mirabase import (
    AnswerStream,
    AsyncAnswerStream,
    AsyncMirabase,
    Mirabase,
    MirabaseConfigError,
    MirabaseConnectionError,
    MirabaseError,
    MirabaseRateLimitError,
    MirabaseServerError,
)
from mirabase._stream import SSEParser

ANSWER = "/v2/retrieval/answer"
FINAL = {"status": "answered", "answer": "We ship on Friday [c1].", "citations": [{"citation_id": "c1"}], "pack_id": "pack_1"}


def event(number: int, name: str, data: dict) -> str:
    return f"id: {number}\nevent: {name}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n"


START = event(1, "start", {"request_id": "req_1", "pack_id": "pack_1", "evidence_count": 2, "partial": False})
WHOLE = (
    ": stream open\n\n"
    + START
    + event(2, "delta", {"text": "We ship "})
    + ": ping\n\n"
    + event(3, "delta", {"text": "on Friday [c1]."})
    + event(4, "final", FINAL)
)


class Parser(unittest.TestCase):
    def parse(self, pieces: list[bytes]) -> list[tuple[str, str]]:
        parser = SSEParser()
        return [found for piece in pieces for found in parser.feed(piece)]

    def test_events_survive_any_split_of_the_bytes(self) -> None:
        text = ": stream open\n\n" + event(1, "delta", {"text": "周五发布 ✓"}) + event(2, "replace", {}) + ": ping\n\n"
        expected = [("delta", json.dumps({"text": "周五发布 ✓"}, ensure_ascii=False)), ("replace", "{}")]
        for wire in (text.encode(), text.replace("\n", "\r\n").encode(), text.replace("\n", "\r").encode()):
            self.assertEqual(self.parse([wire]), expected)
            # Every single cut, which lands inside lines, inside characters and between \r and \n.
            for cut in range(1, len(wire)):
                self.assertEqual(self.parse([wire[:cut], wire[cut:]]), expected, cut)
            self.assertEqual(self.parse([bytes([byte]) for byte in wire]), expected)

    def test_comments_ids_and_an_unfinished_block_yield_nothing(self) -> None:
        self.assertEqual(self.parse([b": ping\n\n: ping\n\nid: 7\nretry: 5\n\n"]), [])
        self.assertEqual(self.parse([b"event: final\ndata: {}\n"]), [])
        self.assertEqual(self.parse([b"data:no space\n\ndata: a\ndata: b\n\n"]), [("message", "no space"), ("message", "a\nb")])


class Base(unittest.TestCase):
    def setUp(self) -> None:
        self.server = FakeServer()
        self.addCleanup(self.server.stop)
        self.sleeps: list[float] = []

    def client(self, **options) -> Mirabase:
        return Mirabase(api_key="mb_live_test", base_url=self.server.url, sleep=self.sleeps.append, **options)

    def bodies(self) -> list[dict]:
        return [json.loads(request.body) for request in self.server.to("POST", ANSWER)]


class Streaming(Base):
    def test_events_text_and_the_final_answer(self) -> None:
        # Cut into pieces that end mid-line, so the client has to put lines back together.
        self.server.route("POST", ANSWER, {"chunks": [WHOLE[index : index + 7] for index in range(0, len(WHOLE), 7)]})
        with self.client().answer.stream("When do we ship?", tier="fast") as stream:
            self.assertIsInstance(stream, AnswerStream)
            events = list(stream)
        self.assertEqual(
            events,
            [
                {"type": "start", "request_id": "req_1", "pack_id": "pack_1", "evidence_count": 2, "partial": False},
                {"type": "delta", "text": "We ship "},
                {"type": "delta", "text": "on Friday [c1]."},
                {"type": "final", "answer": FINAL},
            ],
        )
        self.assertEqual(stream.text, FINAL["answer"])
        self.assertEqual(stream.final_answer(), FINAL)
        request = self.server.to("POST", ANSWER)[0]
        self.assertEqual(json.loads(request.body), {"question": "When do we ship?", "tier": "fast", "stream": True})
        self.assertEqual(request.headers["Accept"], "text/event-stream")
        # One key per call, so a retried open is not charged again.
        self.assertRegex(request.headers["Idempotency-Key"] or "", r"^[0-9a-f-]{36}$")

    def test_nothing_is_sent_until_the_stream_is_read(self) -> None:
        self.server.route("POST", ANSWER, {"chunks": [WHOLE]})
        stream = self.client().answer.stream("q")
        self.assertEqual(self.server.requests, [])
        self.assertEqual(next(stream)["type"], "start")
        self.assertEqual(stream.final_answer(), FINAL)
        # Exhausted without `with`: the connection is closed and the stream stays ended.
        self.assertIsNone(stream._response)
        self.assertEqual(list(stream), [])

    def test_events_arrive_before_the_response_ends(self) -> None:
        release = threading.Event()
        self.addCleanup(release.set)
        self.server.route(
            "POST", ANSWER, {"chunks": [START + event(2, "delta", {"text": "We "}), release.wait, event(3, "final", FINAL)]}
        )
        with self.client().answer.stream("q") as stream:
            self.assertEqual(next(stream)["type"], "start")
            self.assertEqual(next(stream), {"type": "delta", "text": "We "})
            self.assertEqual(stream.text, "We ")
            release.set()
            self.assertEqual(stream.final_answer(), FINAL)

    def test_replace_voids_the_text_so_far(self) -> None:
        final = {**FINAL, "status": "abstained", "answer": "Not enough evidence."}
        wire = event(1, "delta", {"text": "We ship on"}) + event(2, "replace", {}) + event(3, "final", final)
        self.server.route("POST", ANSWER, {"chunks": [wire]})
        texts = []
        with self.client().answer.stream("q") as stream:
            for found in stream:
                texts.append((found["type"], stream.text))
        self.assertEqual(texts, [("delta", "We ship on"), ("replace", ""), ("final", "Not enough evidence.")])

    def test_unknown_events_are_skipped(self) -> None:
        wire = event(1, "usage", {"tokens": 5}) + "event: later\ndata: not json\n\n" + event(2, "final", FINAL)
        self.server.route("POST", ANSWER, {"chunks": [wire]})
        self.assertEqual([found["type"] for found in self.client().answer.stream("q")], ["final"])

    def test_an_error_event_is_raised_like_an_http_error(self) -> None:
        envelope = api_error(502, "model_failed", action="wait_and_retry", field="question", type="server")["json"]
        self.server.route("POST", ANSWER, {"chunks": [START, event(2, "delta", {"text": "We"}), event(3, "error", envelope)]})
        stream = self.client().answer.stream("q")
        seen = []
        with self.assertRaises(MirabaseServerError) as caught:
            for found in stream:
                seen.append(found["type"])
        self.assertEqual(seen, ["start", "delta"])
        error = caught.exception
        self.assertEqual((error.status, error.code, error.message), (502, "model_failed", "model_failed happened"))
        self.assertEqual((error.request_id, error.retryable, error.action, error.field), ("req_123", True, "wait_and_retry", "question"))
        self.assertEqual((error.type, error.operation, error.body), ("server", "Retrieval_answer", envelope))
        self.assertIn("llms.txt", error.doc_url or "")
        self.assertIsNone(stream._response)
        # A started stream is never sent again.
        self.assertEqual(len(self.server.to("POST", ANSWER)), 1)

    def test_a_stream_that_stops_short_is_a_connection_error(self) -> None:
        for reply in (
            {"chunks": [START, event(2, "delta", {"text": "We"})]},
            {"chunks": [START, event(2, "delta", {"text": "We"})], "cut": True},
            {"chunks": [START, "event: final\ndata: {\"status\": \"answ"]},
        ):
            self.server.queue("POST", ANSWER, reply)
            stream = self.client().answer.stream("q")
            with self.assertRaises(MirabaseConnectionError) as caught:
                list(stream)
            self.assertEqual(str(caught.exception), "The answer stream ended before its final event.")
            self.assertEqual(caught.exception.operation, "Retrieval_answer")
            self.assertIsNone(stream._response)

    def test_leaving_early_closes_the_connection(self) -> None:
        hold = threading.Event()
        self.addCleanup(hold.set)
        # More than a socket buffer of text after the pause, so the server notices the client has gone.
        rest = [event(2, "delta", {"text": "x" * 65536})] * 64
        for leave in ("with", "close"):
            self.server.hung_up.clear()
            hold.clear()
            self.server.queue("POST", ANSWER, {"chunks": [START, hold.wait, *rest, event(99, "final", FINAL)]})
            stream = self.client().answer.stream("q")
            if leave == "with":
                with stream:
                    for found in stream:
                        break
            else:
                next(stream)
                stream.close()
                stream.close()
            hold.set()
            self.assertTrue(self.server.hung_up.wait(5), leave)
            self.assertEqual(list(stream), [])
            with self.assertRaises(MirabaseConfigError) as caught:
                stream.final_answer()
            self.assertEqual(caught.exception.code, "stream_closed")

    def test_a_refusal_before_the_stream_opens_is_the_usual_error(self) -> None:
        self.server.queue("POST", ANSWER, api_error(503, "answer_not_configured", retryable=False))
        with self.assertRaises(MirabaseServerError) as caught:
            with self.client().answer.stream("q"):
                self.fail("the stream opened")
        self.assertEqual(caught.exception.code, "answer_not_configured")
        # Without `with`, the same error comes from the first step.
        self.server.queue("POST", ANSWER, api_error(502, "model_failed", retryable=False))
        with self.assertRaises(MirabaseError) as caught:
            next(self.client().answer.stream("q"))
        self.assertEqual(caught.exception.code, "model_failed")
        self.assertEqual(len(self.server.to("POST", ANSWER)), 2)

    def test_a_429_before_the_stream_opens_is_retried(self) -> None:
        refused = api_error(429, "rate_limited", limit="concurrency")
        self.server.queue("POST", ANSWER, {**refused, "headers": {"Retry-After": "2"}})
        self.server.route("POST", ANSWER, {"chunks": [WHOLE]})
        self.assertEqual(self.client().answer.stream("q").final_answer(), FINAL)
        self.assertEqual(self.sleeps, [2.0])
        self.server.queue("POST", ANSWER, refused)
        with self.assertRaises(MirabaseRateLimitError) as caught:
            self.client(max_retries=0).answer.stream("q").final_answer()
        self.assertEqual(caught.exception.limit, "concurrency")

    def test_a_json_reply_is_one_final_event(self) -> None:
        self.server.route("POST", ANSWER, {"json": FINAL})
        stream = self.client().answer.stream("q")
        self.assertEqual(list(stream), [{"type": "final", "answer": FINAL}])
        self.assertEqual(stream.text, FINAL["answer"])

    def test_the_pinned_space_is_sent_unless_the_call_names_spaces(self) -> None:
        self.server.route("POST", ANSWER, {"chunks": [WHOLE]})
        pinned = self.client().space("spc_x")
        pinned.answer.stream("q").final_answer()
        pinned.answer.stream("q", space="spc_y").final_answer()
        pinned.answer.stream("q", spaces=["spc_y", "spc_z"]).final_answer()
        pinned.answer.stream("q", spaces="all").final_answer()
        self.client().answer.stream("q").final_answer()
        self.assertEqual(
            self.bodies(),
            [
                {"question": "q", "space_ids": ["spc_x"], "stream": True},
                {"question": "q", "space_ids": ["spc_y"], "stream": True},
                {"question": "q", "space_ids": ["spc_y", "spc_z"], "stream": True},
                {"question": "q", "stream": True},
                {"question": "q", "stream": True},
            ],
        )

    def test_answer_refuses_stream_before_sending(self) -> None:
        with self.assertRaises(MirabaseConfigError) as caught:
            self.client().answer("q", stream=True)
        error = caught.exception
        self.assertEqual((error.code, error.action), ("stream_not_supported", "use_answer_stream"))
        self.assertEqual(str(error), "answer() returns the whole answer. Use answer.stream() to stream it.")
        self.assertEqual(self.server.requests, [])
        # stream=False is the whole answer, as before, and the flag is not sent.
        self.server.route("POST", ANSWER, {"json": FINAL})
        self.assertEqual(self.client().answer("q", stream=False), FINAL)
        self.assertEqual(self.bodies(), [{"question": "q"}])
        with self.assertRaises(TypeError):
            self.client().answer.stream("q", stream=True)  # type: ignore[call-arg]


class AsyncStreaming(Base):
    def client_async(self, **options) -> AsyncMirabase:
        return AsyncMirabase(api_key="mb_live_test", base_url=self.server.url, sleep=self.sleeps.append, **options)

    def test_async_with_and_async_for(self) -> None:
        self.server.route("POST", ANSWER, {"chunks": [WHOLE[index : index + 11] for index in range(0, len(WHOLE), 11)]})

        async def run() -> None:
            async with self.client_async().space("spc_x") as mb:
                async with mb.answer.stream("q") as stream:
                    self.assertIsInstance(stream, AsyncAnswerStream)
                    kinds = [found["type"] async for found in stream]
                    self.assertEqual(kinds, ["start", "delta", "delta", "final"])
                    self.assertEqual(stream.text, FINAL["answer"])
                    self.assertEqual(await stream.final_answer(), FINAL)
                # Without `async with`.
                self.assertEqual(await mb.answer.stream("q").final_answer(), FINAL)

        asyncio.run(run())
        self.assertEqual(self.bodies(), [{"question": "q", "space_ids": ["spc_x"], "stream": True}] * 2)

    def test_leaving_early_and_aclose_close_the_connection(self) -> None:
        hold = threading.Event()
        self.addCleanup(hold.set)
        rest = [event(2, "delta", {"text": "x" * 65536})] * 64
        self.server.route("POST", ANSWER, {"chunks": [START, hold.wait, *rest, event(99, "final", FINAL)]})

        async def run() -> None:
            mb = self.client_async()
            async with mb.answer.stream("q") as stream:
                async for found in stream:
                    break
            hold.set()
            self.assertTrue(await asyncio.to_thread(self.server.hung_up.wait, 5))
            self.assertEqual([found async for found in stream], [])
            self.server.hung_up.clear()
            hold.clear()
            stream = mb.answer.stream("q")
            self.assertEqual((await anext(stream))["type"], "start")
            await stream.aclose()
            hold.set()
            self.assertTrue(await asyncio.to_thread(self.server.hung_up.wait, 5))

        asyncio.run(run())

    def test_errors_and_stream_true(self) -> None:
        envelope = api_error(502, "model_failed")["json"]
        self.server.route("POST", ANSWER, {"chunks": [START, event(2, "error", envelope)]})

        async def run() -> None:
            mb = self.client_async()
            with self.assertRaises(MirabaseServerError):
                async with mb.answer.stream("q") as stream:
                    async for _ in stream:
                        pass
            with self.assertRaises(MirabaseConfigError) as caught:
                await mb.answer("q", stream=True)
            self.assertEqual(caught.exception.code, "stream_not_supported")

        asyncio.run(run())
        self.assertEqual(len(self.server.to("POST", ANSWER)), 1)


if __name__ == "__main__":
    unittest.main()
