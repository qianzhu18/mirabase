"""0.4.0: payment-required errors, response metadata, base URL checks, the key on redirects."""

from __future__ import annotations

import copy
import json
import pickle
import unittest
from pathlib import Path
from typing import Any

import mirabase
from fake_server import FakeServer, api_error
from mirabase import (
    PAYMENT_REQUIRED_CODES,
    Mirabase,
    MirabaseConfigError,
    MirabaseError,
    MirabasePaymentRequiredError,
    MirabaseRateLimitError,
    RequestOptions,
    ResponseMeta,
    response_meta,
)
from mirabase._meta import RateLimitInfo, TokenUsage, usable_base_url

USAGE_HEADERS = {
    "X-Request-Id": "req_usage",
    "RateLimit-Limit": "120",
    "RateLimit-Remaining": "119",
    "RateLimit-Reset": "1",
    "Mirabase-Tokens-Charged": "812",
    "Mirabase-Tokens-Reserved": "0",
    "Mirabase-Tokens-Remaining": "999188",
}


class Base(unittest.TestCase):
    def setUp(self) -> None:
        self.server = FakeServer()
        self.addCleanup(self.server.stop)

    def client(self, **options: Any) -> Mirabase:
        return Mirabase(api_key="mb_live_test", base_url=self.server.url, sleep=lambda _: None, **options)


class PaymentRequired(Base):
    def test_every_402_code_is_its_own_class_and_is_never_retried(self) -> None:
        for code in PAYMENT_REQUIRED_CODES:
            with self.subTest(code=code):
                self.server.requests.clear()
                self.server.queue(
                    "POST", "/v2/retrieval/context", api_error(402, code, action="top_up_balance", retryable=True)
                )
                with self.assertRaises(MirabasePaymentRequiredError) as caught:
                    self.client().context("what changed?", space="spc_1")
                self.assertIsInstance(caught.exception, MirabaseError)
                self.assertEqual((caught.exception.code, caught.exception.action), (code, "top_up_balance"))
                self.assertEqual(len(self.server.to("POST", "/v2/retrieval/context")), 1)

    def test_quota_exceeded_names_the_quota_and_is_not_retried(self) -> None:
        self.server.route(
            "POST", "/v2/retrieval/context", api_error(429, "quota_exceeded", retryable=False, quota="model_tokens")
        )
        with self.assertRaises(MirabaseRateLimitError) as caught:
            self.client().context("x", space="spc_1")
        self.assertEqual(caught.exception.quota, "model_tokens")
        self.assertEqual(len(self.server.to("POST", "/v2/retrieval/context")), 1)


class Metadata(Base):
    def test_response_meta_and_hooks_report_request_id_rate_limit_and_tokens(self) -> None:
        failed = api_error(503, "answer_unavailable")
        failed["headers"] = {"X-Request-Id": "req_1"}
        self.server.queue("POST", "/v2/retrieval/answer", failed)
        body = {"answer": "Friday.", "citations": [], "answered": True}
        self.server.route("POST", "/v2/retrieval/answer", {"headers": USAGE_HEADERS, "json": body})
        seen: list[ResponseMeta] = []
        per_call: list[ResponseMeta] = []
        mb = self.client(on_response=seen.append)
        # The 503 is retried with the same Idempotency-Key; the hooks see both responses.
        answer = mb.answer("when?", space="spc_1", options=RequestOptions(on_response=per_call.append))
        expected = ResponseMeta(
            operation="Retrieval_answer",
            method="POST",
            status=200,
            request_id="req_usage",
            rate_limit=RateLimitInfo(limit=120, remaining=119, reset_seconds=1),
            tokens=TokenUsage(charged=812, reserved=0, remaining=999188),
        )
        self.assertEqual(response_meta(answer), expected)
        self.assertEqual([(meta.status, meta.request_id) for meta in seen], [(503, "req_1"), (200, "req_usage")])
        self.assertEqual([meta.status for meta in per_call], [503, 200])
        self.assertEqual(per_call[1], expected)
        # Still the dict it was: equal, serialisable, copyable, picklable.
        self.assertEqual(answer, body)
        self.assertIsInstance(answer, dict)
        self.assertEqual(json.loads(json.dumps(answer)), body)
        self.assertEqual(copy.deepcopy(answer), body)
        self.assertEqual(pickle.loads(pickle.dumps(answer)), body)
        self.assertIsNone(response_meta(body))
        self.assertIsNone(response_meta("text"))

    def test_without_usage_headers_and_with_a_raising_hook(self) -> None:
        self.server.route("GET", "/v2/spaces/spc_1", {"json": {"id": "spc_1"}})

        def broken(_: ResponseMeta) -> None:
            raise RuntimeError("hook bug")

        mb = self.client(on_response=broken)
        with self.assertLogs("mirabase", level="WARNING") as logs:
            space = mb.spaces.get("spc_1")
            mb.spaces.get("spc_1")
        self.assertEqual(space, {"id": "spc_1"})
        self.assertEqual(len(logs.records), 1)
        meta = response_meta(space)
        self.assertIsNotNone(meta)
        assert meta is not None
        self.assertIsNone(meta.tokens)
        self.assertIsNone(meta.rate_limit)

    def test_exports(self) -> None:
        for name in ("MirabasePaymentRequiredError", "ResponseMeta", "TokenUsage", "RateLimitInfo", "response_meta"):
            self.assertIn(name, mirabase.__all__)


class BaseUrl(unittest.TestCase):
    ACCEPTED = [
        ("https://api.mirabase.io", "https://api.mirabase.io"),
        ("https://api.mirabase.io/", "https://api.mirabase.io"),
        ("https://gateway.example.com/mirabase/", "https://gateway.example.com/mirabase"),
        ("HTTPS://API.mirabase.io", "https://API.mirabase.io"),
        ("http://127.0.0.1:4379", "http://127.0.0.1:4379"),
        ("http://localhost:4379", "http://localhost:4379"),
        ("http://[::1]:4379", "http://[::1]:4379"),
        ("http://10.0.3.7", "http://10.0.3.7"),
        ("http://192.168.1.2:8080", "http://192.168.1.2:8080"),
        ("http://mirabase:4379", "http://mirabase:4379"),
        ("http://mirabase.default.svc.cluster.local", "http://mirabase.default.svc.cluster.local"),
        ("http://host.docker.internal:4379", "http://host.docker.internal:4379"),
    ]
    REFUSED = [
        ("", "empty"),
        ("api.mirabase.io", "https://"),
        ("ftp://api.mirabase.io", "https://"),
        ("file:///etc/passwd", "https://"),
        ("https://" + "user:secret-token" + "@api.mirabase.io", "user name or password"),
        ("https://api.mirabase.io?key=1", "query"),
        ("https://api.mirabase.io#x", "fragment"),
        ("http://api.mirabase.io", "unencrypted"),
        ("http://8.8.8.8", "unencrypted"),
        ("http://169.254.169.254/latest", "link-local"),
        ("https://169.254.169.254", "link-local"),
        ("http://2852039166", "link-local"),
        ("http://[fe80::1]", "link-local"),
        ("http://[::ffff:169.254.169.254]", "link-local"),
        ("http://0.0.0.0:4379", "unspecified"),
        ("https://api.mirabase.io:99999", "valid URL"),
    ]

    def test_accepted(self) -> None:
        for given, expected in self.ACCEPTED:
            with self.subTest(given=given):
                self.assertEqual(usable_base_url(given), expected)

    def test_refused_without_repeating_the_url(self) -> None:
        for given, reason in self.REFUSED:
            with self.subTest(given=given):
                with self.assertRaises(MirabaseConfigError) as caught:
                    usable_base_url(given)
                self.assertEqual(caught.exception.code, "invalid_base_url")
                self.assertIn(reason, str(caught.exception))
                self.assertNotIn("secret-token", str(caught.exception))

    def test_insecure_http_is_opt_in_and_checked_before_sending(self) -> None:
        self.assertEqual(usable_base_url("http://api.example.com", True), "http://api.example.com")
        with self.assertRaises(MirabaseConfigError):
            Mirabase(api_key="k", base_url="http://api.example.com")
        Mirabase(api_key="k", base_url="http://api.example.com", allow_insecure_http=True)


class Redirects(Base):
    def test_the_key_does_not_follow_a_redirect_to_another_origin(self) -> None:
        other = FakeServer()
        self.addCleanup(other.stop)
        other.route("GET", "/v2/spaces/spc_1", {"json": {"id": "spc_1"}})
        self.server.route(
            "GET", "/v2/spaces/spc_1", {"status": 307, "headers": {"Location": f"{other.url}/v2/spaces/spc_1"}, "text": ""}
        )
        self.assertEqual(self.client().spaces.get("spc_1"), {"id": "spc_1"})
        self.assertEqual(self.server.to("GET", "/v2/spaces/spc_1")[0].headers.get("Authorization"), "Bearer mb_live_test")
        self.assertIsNone(other.to("GET", "/v2/spaces/spc_1")[0].headers.get("Authorization"))

    def test_the_key_follows_a_redirect_on_the_same_origin(self) -> None:
        self.server.route("GET", "/v2/spaces/spc_1", {"status": 307, "headers": {"Location": "/v2/spaces/spc_2"}, "text": ""})
        self.server.route("GET", "/v2/spaces/spc_2", {"json": {"id": "spc_2"}})
        self.assertEqual(self.client().spaces.get("spc_1"), {"id": "spc_2"})
        self.assertEqual(self.server.to("GET", "/v2/spaces/spc_2")[0].headers.get("Authorization"), "Bearer mb_live_test")


if __name__ == "__main__":
    unittest.main()


class RetrievalIdempotency(Base):
    PATHS = ("/v2/retrieval/search", "/v2/retrieval/context", "/v2/retrieval/answer")

    def test_one_key_per_call_on_every_retry(self) -> None:
        for path in self.PATHS:
            self.server.queue("POST", path, api_error(503, "unavailable"))
            self.server.queue("POST", path, api_error(502, "model_failed"))
        self.server.route("POST", "/v2/retrieval/search", {"json": {"data": []}})
        self.server.route("POST", "/v2/retrieval/context", {"json": {"pack_id": "p", "items": []}})
        self.server.route("POST", "/v2/retrieval/answer", {"json": {"answer": "a", "citations": [], "status": "answered"}})
        mb = self.client()
        mb.search("q", space="spc_1")
        mb.context("q", space="spc_1")
        mb.answer("q", space="spc_1")
        for path in self.PATHS:
            keys = [request.headers.get("Idempotency-Key") for request in self.server.to("POST", path)]
            self.assertEqual(len(keys), 3, path)
            self.assertEqual(len(set(keys)), 1, path)
            self.assertRegex(keys[0] or "", r"^[0-9a-f-]{36}$")
        mb.search("q", space="spc_1")
        mb.answer("q", space="spc_1", options=RequestOptions(idempotency_key="job-7:answer"))
        searches = [request.headers.get("Idempotency-Key") for request in self.server.to("POST", "/v2/retrieval/search")]
        self.assertNotEqual(searches[3], searches[0])
        self.assertEqual(self.server.to("POST", "/v2/retrieval/answer")[-1].headers.get("Idempotency-Key"), "job-7:answer")

    def test_a_streamed_answer_opens_with_one_key(self) -> None:
        self.server.queue("POST", "/v2/retrieval/answer", api_error(503, "unavailable"))
        final = json.dumps({"answer": "a", "citations": [], "status": "answered"})
        self.server.route("POST", "/v2/retrieval/answer", {"chunks": [f"event: final\ndata: {final}\n\n"]})
        with self.client().answer.stream("q", space="spc_1") as stream:
            for _ in stream:
                pass
        keys = [request.headers.get("Idempotency-Key") for request in self.server.to("POST", "/v2/retrieval/answer")]
        self.assertEqual(len(keys), 2)
        self.assertEqual(keys[0], keys[1])


class DateTimes(Base):
    def test_date_times_go_out_with_seconds(self) -> None:
        from datetime import datetime, timedelta, timezone

        self.server.route("POST", "/v2/retrieval/search", {"json": {"data": []}})
        aware = datetime(2026, 11, 22, 10, 0, tzinfo=timezone(timedelta(hours=8)))
        self.client().search(
            "q",
            space="spc_1",
            reference_time="2026-11-22T10:00Z",
            filter={
                "occurred_from": "2026-11-01T00:00+0800",
                "occurred_to": aware,  # type: ignore[typeddict-item]
                "metadata": {"since": "2026-11-22T10:00Z"},
            },
        )
        body = json.loads(self.server.to("POST", "/v2/retrieval/search")[0].body)
        self.assertEqual(body["reference_time"], "2026-11-22T10:00:00Z")
        self.assertEqual(body["filter"]["occurred_from"], "2026-11-01T00:00:00+08:00")
        self.assertEqual(body["filter"]["occurred_to"], "2026-11-22T10:00:00+08:00")
        self.assertEqual(body["filter"]["metadata"]["since"], "2026-11-22T10:00Z")

    def test_full_instant(self) -> None:
        from mirabase._instants import INSTANT_FIELDS, full_instant

        self.assertEqual(full_instant("2026-11-22T10:00Z"), "2026-11-22T10:00:00Z")
        self.assertEqual(full_instant("2026-11-22t10:00z"), "2026-11-22T10:00:00Z")
        self.assertEqual(full_instant("2026-11-22T10:00-05:00"), "2026-11-22T10:00:00-05:00")
        self.assertEqual(full_instant("2026-11-22T10:00:07.5Z"), "2026-11-22T10:00:07.5Z")
        self.assertEqual(full_instant("next tuesday"), "next tuesday")
        # The same list as the TypeScript SDK, which checks it against the specification.
        ts = (Path(__file__).parents[2] / "sdk" / "src" / "developer" / "instants.ts")
        if ts.exists():
            import re

            block = ts.read_text("utf-8").split("new Set([", 1)[1].split("])", 1)[0]
            self.assertEqual(set(re.findall(r'"([a-z_]+)"', block)), set(INSTANT_FIELDS))

    def test_a_naive_datetime_is_refused(self) -> None:
        from datetime import datetime

        with self.assertRaises(ValueError):
            self.client().search("q", space="spc_1", reference_time=datetime(2026, 11, 22))  # type: ignore[arg-type]
