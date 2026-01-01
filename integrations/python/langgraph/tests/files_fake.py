"""A Space's files, served by the shared fake API: enough of `/v2` for the store (write, read, list, delete, search).
Names compare case-insensitively, as Mirabase compares them, so an encoding that let two keys collide would show."""

from __future__ import annotations

import json
import re
from typing import Any

from fake_server import api_error
from fakes import SPACE, FakeServer

BASE = f"/v2/spaces/{SPACE}"


class FakeFiles:
    def __init__(self, server: FakeServer) -> None:
        self.files: dict[str, tuple[str, bytes, int]] = {}
        self.clock = 0
        self.writes: list[dict[str, str]] = []
        server.route("PUT", f"{BASE}/files", self._write)
        server.route("GET", f"{BASE}/files", self._read)
        server.route("GET", f"{BASE}/tree", self._tree)
        server.route("POST", f"{BASE}/tree/operations", self._operations)
        server.route("POST", "/v2/retrieval/search", self._search)

    def put(self, path: str, data: bytes) -> None:
        self.clock += 1
        self.files[path.casefold()] = (path, data, self.clock)

    def _write(self, request: Any) -> dict[str, Any]:
        self.writes.append(dict(request.query))
        self.put(request.query["path"], request.body)
        return {"json": {"entry_id": "ent_x", "version_id": f"ver_{self.clock}", "etag": f'"ver_{self.clock}"'}}

    def _read(self, request: Any) -> dict[str, Any]:
        found = self.files.get(request.query["path"].casefold())
        if found is None:
            return api_error(404, "not_found", retryable=False)
        return {
            "text": found[1].decode(),
            "headers": {
                "ETag": f'"ver_{found[2]}"',
                "Mirabase-Version-Id": f"ver_{found[2]}",
                "Mirabase-Entry-Id": "e",
            },
        }

    def _under(self, directory: str) -> list[tuple[str, bytes, int]]:
        prefix = directory.casefold().rstrip("/") + "/"
        return [value for key, value in self.files.items() if key.startswith(prefix)]

    def _tree(self, request: Any) -> dict[str, Any]:
        found = self._under(request.query.get("path", "/"))
        if not found:
            return api_error(404, "not_found", retryable=False)
        nodes = [
            {
                "path": path,
                "name": path.rsplit("/", 1)[-1],
                "kind": "file",
                "modified_at": f"2026-11-22T00:00:{clock:02d}Z",
                "updated_at": f"2026-11-22T00:00:{clock:02d}Z",
            }
            for path, _, clock in found
        ]
        return {"json": {"data": nodes, "changes_cursor": "cur"}}

    def _operations(self, request: Any) -> dict[str, Any]:
        for operation in json.loads(request.body)["operations"]:
            if operation["op"] != "delete" or self.files.pop(operation["path"].casefold(), None) is None:
                return api_error(404, "not_found", retryable=False)
        return {"json": {"results": []}}

    def _search(self, request: Any) -> dict[str, Any]:
        sent = json.loads(request.body)
        words = set(re.findall(r"\w+", sent["query"].lower()))
        hits = []
        for path, data, _ in self._under(sent.get("path", "/")):
            overlap = len(words & set(re.findall(r"\w+", data.decode().lower())))
            if overlap:
                hits.append({"path": path, "score": overlap / (len(words) or 1), "text": data.decode()[:80]})
        hits.sort(key=lambda hit: -hit["score"])
        return {
            "json": {
                "data": [
                    {
                        "entry_id": f"ent_{n}",
                        "version_id": f"ver_{n}",
                        "title": hit["path"].rsplit("/", 1)[-1],
                        "citation_id": f"c{n}",
                        "source_type": "file",
                        **hit,
                    }
                    for n, hit in enumerate(hits[: sent.get("limit", 20)], 1)
                ]
            }
        }
