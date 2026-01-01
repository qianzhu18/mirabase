"""Closing a stream from another task, and the error paths around it."""
from __future__ import annotations

import asyncio
import http.server
import os
import socketserver
import threading
import time
import unittest
from contextlib import AbstractContextManager
from unittest import mock

from mirabase import AsyncMirabase, Mirabase, MirabaseRateLimitError, MirabaseServerError
from mirabase._http import error_from_body, parse_retry_after

OP = {"id": "Ingest_ingest", "method": "POST", "path": "/v2/x", "stage": "live"}


class _Silent(http.server.BaseHTTPRequestHandler):
    """Opens an answer stream, sends the start event, then stays silent the way the retrieval phase does."""

    protocol_version = "HTTP/1.1"
    hold = 8.0
    disconnected = threading.Event()

    def do_POST(self) -> None:  # noqa: N802
        self.rfile.read(int(self.headers.get("Content-Length", "0")))
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Transfer-Encoding", "chunked")
        self.end_headers()
        body = b'id: 1\nevent: start\ndata: {"request_id":"r"}\n\n'
        self.wfile.write(b"%x\r\n%s\r\n" % (len(body), body))
        self.wfile.flush()
        # The client hanging up shows as end of input on the request side.
        self.connection.settimeout(self.hold)
        try:
            if self.connection.recv(1) == b"":
                _Silent.disconnected.set()
        except OSError:
            pass

    def log_message(self, *_: object) -> None:
        pass


class AsyncStreamClose(unittest.TestCase):
    def setUp(self) -> None:
        _Silent.disconnected.clear()
        self.server = socketserver.ThreadingTCPServer(("127.0.0.1", 0), _Silent)
        self.server.daemon_threads = True
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.base = f"http://127.0.0.1:{self.server.server_address[1]}"

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()

    def _run(self, stop: str, base_url: str | None = None) -> float:
        client = AsyncMirabase(_client=Mirabase(api_key="k", base_url=base_url or self.base, max_retries=0))

        async def main() -> float:
            stream = client.answer.stream("q")
            first = await stream.__anext__()
            self.assertEqual(first["type"], "start")
            pending = asyncio.ensure_future(stream.__anext__())
            await asyncio.sleep(0.3)  # the worker thread is now blocked reading the silent connection
            started = time.monotonic()
            if stop == "aclose":
                await stream.aclose()
            pending.cancel()
            try:
                await pending
            except (asyncio.CancelledError, StopAsyncIteration):
                pass
            return started

        started = asyncio.run(main())  # asyncio.run waits for the worker thread before it returns
        return time.monotonic() - started

    def test_aclose_unblocks_the_pending_read_and_drops_the_connection(self) -> None:
        self.assertLess(self._run("aclose"), 2.0)
        self.assertTrue(_Silent.disconnected.wait(2.0), "the server never saw the connection close")

    def test_cancelling_the_task_unblocks_the_pending_read(self) -> None:
        self.assertLess(self._run("cancel"), 2.0)
        self.assertTrue(_Silent.disconnected.wait(2.0), "the server never saw the connection close")

    # Behind HTTP(S)_PROXY the request goes through urllib, not the connection pool. Closing used to wait for the
    # buffered reader's lock, which the worker thread holds in read1 until the server's next byte: aclose() froze the
    # event loop for 7.7 s. The silent server doubles as the proxy: it answers the absolute URI.
    def _proxied(self) -> AbstractContextManager[object]:
        return mock.patch.dict(os.environ, {"HTTP_PROXY": self.base, "http_proxy": self.base, "NO_PROXY": "", "no_proxy": ""})

    def test_aclose_unblocks_the_pending_read_behind_a_proxy(self) -> None:
        with self._proxied():
            self.assertLess(self._run("aclose", "http://api.internal"), 2.0)
        self.assertTrue(_Silent.disconnected.wait(2.0), "the server never saw the connection close")

    def test_cancelling_the_task_unblocks_the_pending_read_behind_a_proxy(self) -> None:
        with self._proxied():
            self.assertLess(self._run("cancel", "http://api.internal"), 2.0)
        self.assertTrue(_Silent.disconnected.wait(2.0), "the server never saw the connection close")


class ErrorPaths(unittest.TestCase):
    def test_retry_after_http_date_without_a_zone_is_gmt(self) -> None:
        for value in ("Wed, 21 Oct 2015 07:28:00 -0000", "Wed, 21 Oct 2015 07:28:00"):
            self.assertEqual(parse_retry_after(value), 0.0)
        error = error_from_body(429, {"error": {"code": "rate_limited"}}, OP, {"Retry-After": "Wed, 21 Oct 2015 07:28:00"})
        self.assertIsInstance(error, MirabaseRateLimitError)
        self.assertEqual(error.retry_after_seconds, 0.0)


class _CutErrorBody(http.server.BaseHTTPRequestHandler):
    """A 503 whose body stops halfway: reading it raises ``http.client.IncompleteRead``."""

    protocol_version = "HTTP/1.1"
    calls = 0

    def do_GET(self) -> None:  # noqa: N802
        _CutErrorBody.calls += 1
        self.send_response(503)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", "200")
        self.end_headers()
        self.wfile.write(b'{"error": {"code": "unava')
        self.wfile.flush()
        self.close_connection = True

    def log_message(self, *_: object) -> None:
        pass


class CutErrorBody(unittest.TestCase):
    def test_a_cut_error_body_is_a_server_error_and_is_retried(self) -> None:
        _CutErrorBody.calls = 0
        server = socketserver.ThreadingTCPServer(("127.0.0.1", 0), _CutErrorBody)
        server.daemon_threads = True
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            client = Mirabase(api_key="k", base_url=f"http://127.0.0.1:{server.server_address[1]}", max_retries=1, sleep=lambda _: None)
            with self.assertRaises(MirabaseServerError) as caught:
                client.whoami()
            self.assertEqual(caught.exception.status, 503)
            self.assertEqual(_CutErrorBody.calls, 2)
        finally:
            server.shutdown()
            server.server_close()


if __name__ == "__main__":
    unittest.main()
