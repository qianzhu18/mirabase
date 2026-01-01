"""Date-times the SDK sends always carry seconds.

The API reads RFC 3339, which requires them, and refuses ``2026-11-22T10:00Z`` with 422; a person or a model writing a
time often leaves them out. Only the request fields the specification declares as date-times are touched
(``INSTANT_FIELDS``, checked against the spec by the TypeScript SDK's tests and ``test_release_04``), wherever they sit
in a body or a query, and never inside ``metadata``, which is the caller's own data. An aware ``datetime`` becomes
``isoformat()``; a naive one is refused, since it names no instant; a string with hours and minutes but no seconds gets
``:00``; anything else is sent as it is, so the service still reports a malformed value.
"""

from __future__ import annotations

import re
from datetime import datetime
from typing import Any

INSTANT_FIELDS = frozenset(
    {
        "as_of",
        "ended_at",
        "expires_at",
        "occurred_at",
        "occurred_from",
        "occurred_to",
        "reference_time",
        "since",
        "started_at",
        "timestamp",
        "until",
        "valid_to",
    }
)

_WITHOUT_SECONDS = re.compile(r"(\d{4}-\d{2}-\d{2})[Tt ](\d{2}:\d{2})([Zz]|[+-]\d{2}:?\d{2})")


def full_instant(value: str) -> str:
    """``2026-11-22T10:00Z`` → ``2026-11-22T10:00:00Z``; ``+0800`` → ``+08:00``. Other strings unchanged."""
    match = _WITHOUT_SECONDS.fullmatch(value)
    if match is None:
        return value
    date, time, zone = match.groups()
    if zone in ("Z", "z"):
        zone = "Z"
    elif ":" not in zone:
        zone = f"{zone[:3]}:{zone[3:]}"
    return f"{date}T{time}:00{zone}"


def _instant(name: str, value: Any) -> Any:
    if isinstance(value, datetime):
        if value.tzinfo is None or value.utcoffset() is None:
            raise ValueError(f"{name} needs a timezone: pass an aware datetime or an RFC 3339 string with an offset")
        return value.isoformat()
    return full_instant(value) if isinstance(value, str) else value


def with_full_instants(value: Any) -> Any:
    """A copy of a JSON body with its date-time fields in full; the caller's object is not changed."""
    if isinstance(value, dict):
        return {
            key: item
            if key == "metadata"
            else _instant(key, item)
            if key in INSTANT_FIELDS and isinstance(item, (str, datetime))
            else with_full_instants(item)
            for key, item in value.items()
        }
    if isinstance(value, (list, tuple)):
        return [with_full_instants(item) for item in value]
    return value


def query_value(name: str, value: Any) -> Any:
    """A query value: a date-time field in full, anything else as given."""
    return _instant(name, value) if name in INSTANT_FIELDS else value
