"""The local stand-in for the Mirabase API that every Python integration is tested against: the SDK's own test
server (``sdk-python/tests/fake_server.py``, a real HTTP socket, scripted per route), plus canned replies for the
routes the integrations call. No network beyond 127.0.0.1, no model calls."""

from __future__ import annotations

import json
import re
import sys
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "sdk-python" / "tests"))

from fake_server import FakeServer, Recorded  # noqa: E402
from mirabase import Mirabase  # noqa: E402

SPACE = "spc_default"

__all__ = [
    "CONVERSATION_FIXTURES",
    "SPACE",
    "FakeServer",
    "Recorded",
    "answer",
    "body",
    "client_for",
    "context_pack",
    "entry",
    "hit",
    "receipt",
    "service_renders",
    "service_stores",
]


def hit(n: int, text: str, path: str | None = None) -> dict[str, Any]:
    path = path or f"/notes/{n}.md"
    return {
        "entry_id": f"ent_{n}",
        "version_id": f"ver_{n}",
        "space_id": SPACE,
        "title": path.rsplit("/", 1)[-1],
        "text": text,
        "score": 1 - n / 10,
        "citation_id": f"c{n}",
        "source_type": "file",
        "path": path,
    }


def _item(h: dict[str, Any]) -> dict[str, Any]:
    out = {k: v for k, v in h.items() if k not in ("score", "source_type")}
    out["source"] = "knowledge"
    return out


ROUTE = {"purpose": "task", "tier": "standard", "rules_fired": [], "sources": [], "unused_tokens": 0}


def context_pack(items: list[dict[str, Any]]) -> dict[str, Any]:
    return {
        "pack_id": "trc_pack",
        "items": [_item(h) for h in items],
        "route": ROUTE,
        "tokens_used": 10,
        "budget_tokens": 4000,
        "tokenizer": "cl100k_base",
        "omitted": {"count": 0},
        "scope_used": {"space_ids": [SPACE]},
        "partial": False,
        "rendered": {"text": "\n".join(f"[{h['citation_id']}] {h['path']}\n{h['text']}" for h in items), "tokens": 10},
    }


def answer(text: str, cited: list[dict[str, Any]]) -> dict[str, Any]:
    out: dict[str, Any] = {
        "status": "answered" if cited else "abstained",
        "answer": text,
        "citations": [_item(h) for h in cited],
        "evidence_count": len(cited),
        "pack_id": "trc_pack",
        "partial": False,
        "route": ROUTE,
    }
    if not cited:
        out["reason"] = "insufficient_evidence"
    return out


receipt = {"entry_id": "ent_conv", "version_id": "ver_conv", "job_id": "job_1", "knowledge": {"state": "searchable"}}


def entry(entry_id: str, created_at: str, session_id: str, metadata: dict[str, Any] | None = None) -> dict[str, Any]:
    return {
        "id": entry_id,
        "space_id": SPACE,
        "title": f"Conversation {session_id}",
        "latest_version_id": f"ver_{entry_id}",
        "metadata": {"session_id": session_id, **(metadata or {})},
        "source_type": "agent-conversation",
        "created_at": created_at,
        "updated_at": created_at,
        "file": None,
        "knowledge": {"state": "indexed"},
        "memory": None,
        "memory_exclude": False,
        "access": {"role": "owner", "capabilities": []},
    }


def client_for(server: FakeServer) -> Mirabase:
    server.with_default_space(SPACE)
    return Mirabase(api_key="mb_test_key", base_url=server.url, max_retries=0)


def body(request: Recorded) -> dict[str, Any]:
    return json.loads(request.body or b"{}")


# Conversation batches as the engine stored them: written by the TypeScript tests with the engine's own renderer,
# redaction and normalisation (``integrations/js/openai-agents/test/conversation.test.ts``).
CONVERSATION_FIXTURES: list[dict[str, Any]] = json.loads(
    (Path(__file__).resolve().parents[2] / "testing" / "conversation-fixtures.json").read_text()
)


def _head_time(value: str) -> str:
    moment = datetime.fromisoformat(value.replace("Z", "+00:00")).astimezone(UTC)
    weekday = ("Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun")[moment.weekday()]
    return f"{moment:%Y-%m-%d} ({weekday}) {moment:%H:%M}"


# What the service removes from the ends of a string (JavaScript's ``String.prototype.trim``).
_SERVICE_WHITE_SPACE = (
    "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a"
    "\u2028\u2029\u202f\u205f\u3000\ufeff"
)


def service_renders(sent: dict[str, Any]) -> tuple[dict[str, Any], str]:
    """The metadata and the text the service stores for a conversation ingest, before a worker has processed it,
    without secret redaction: the messages that have text, rendered. The same output as the engine's renderer:
    ``test_conversation.py`` checks it against the fixtures."""
    messages = [
        m for m in sent["messages"] if isinstance(m.get("content"), str) and m["content"].strip(_SERVICE_WHITE_SPACE)
    ]
    text = "\n\n".join(f"[{_head_time(m['timestamp'])}] {m['role']}: {m['content']}" for m in messages)
    metadata = {**(sent.get("metadata") or {})}
    metadata.setdefault("session_id", sent["session_id"].strip(_SERVICE_WHITE_SPACE))
    return metadata, text


def service_stores(sent: dict[str, Any]) -> tuple[dict[str, Any], str]:
    """As ``service_renders``, with the text view as it is after processing: normalised."""
    metadata, text = service_renders(sent)
    text = text.replace("\r\n", "\n").replace("\r", "\n").replace("\0", "")
    return metadata, re.sub(r"\n{4,}", "\n\n\n", text).strip(_SERVICE_WHITE_SPACE)
