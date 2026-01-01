"""Receiving webhooks.

Mirabase signs every request with ``Mirabase-Signature: t=<unix seconds>,v1=<hex>``, where ``v1`` is HMAC-SHA256 of
``t + "." + raw body`` keyed by the whole secret string (``whsec_…``). Verify against the raw bytes you received,
before parsing JSON, and dedupe on ``Mirabase-Delivery-Id``: a retry resends the same batch.
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import hmac
import json
import re
import time

from ._generated import types

# ASCII only: ``\d`` also matches other scripts' digits, which ``int()`` accepts but ``.encode("ascii")`` rejects.
_TIMESTAMP = re.compile(r"[0-9]{1,12}")
_SIGNATURE = re.compile(r"[0-9a-f]{64}")


def verify_webhook_signature(
    *,
    secret: str,
    header: str | None,
    body: str | bytes,
    tolerance_seconds: int = 300,
    now_seconds: int | None = None,
) -> bool:
    """True when ``header`` is a valid, fresh signature of ``body``. Several ``v1`` values (a future rotation) are fine."""
    if header is None:
        return False
    parts = [part.strip().split("=", 1) for part in header.split(",")]
    timestamp = next((part[1] for part in parts if len(part) == 2 and part[0] == "t"), None)
    if timestamp is None or _TIMESTAMP.fullmatch(timestamp) is None:
        return False
    now = int(time.time()) if now_seconds is None else now_seconds
    if abs(now - int(timestamp)) > tolerance_seconds:
        return False
    raw = body.encode("utf-8") if isinstance(body, str) else body
    expected = hmac.new(secret.encode("utf-8"), timestamp.encode("ascii") + b"." + raw, hashlib.sha256).hexdigest()
    # The header is attacker-controlled and ``compare_digest`` raises on non-ASCII strings: compare well-formed values only.
    signatures = [part[1] for part in parts if len(part) == 2 and part[0] == "v1" and _SIGNATURE.fullmatch(part[1])]
    return any(hmac.compare_digest(signature, expected) for signature in signatures)


def parse_webhook(
    *,
    secret: str,
    header: str | None,
    body: str | bytes,
    tolerance_seconds: int = 300,
    now_seconds: int | None = None,
) -> types.WebhookPayload:
    """Verify, then parse the body. Raises ``ValueError`` when the signature does not hold."""
    if not verify_webhook_signature(
        secret=secret, header=header, body=body, tolerance_seconds=tolerance_seconds, now_seconds=now_seconds
    ):
        raise ValueError("Mirabase webhook signature is invalid or too old")
    payload: types.WebhookPayload = json.loads(body)
    return payload


def verify_standard_webhook(
    *,
    secret: str,
    headers: "dict[str, str] | object",
    body: str | bytes,
    tolerance_seconds: int = 300,
    now_seconds: int | None = None,
) -> bool:
    """Billing alerts are signed with Standard Webhooks: ``webhook-id``, ``webhook-timestamp`` and ``webhook-signature``
    (``v1,<base64>`` entries separated by spaces), HMAC-SHA256 of ``id.timestamp.body`` keyed by the base64 bytes after
    ``whsec_``. Any Standard Webhooks library verifies them too. ``headers`` is any mapping with ``.get`` or ``.items``."""

    def header(name: str) -> str | None:
        items = getattr(headers, "items", None)
        if items is None:
            return None
        for key, value in items():
            if isinstance(key, str) and key.lower() == name:
                return str(value)
        return None

    message_id, timestamp, signatures = header("webhook-id"), header("webhook-timestamp"), header("webhook-signature")
    if message_id is None or timestamp is None or signatures is None or _TIMESTAMP.fullmatch(timestamp) is None:
        return False
    now = int(time.time()) if now_seconds is None else now_seconds
    if abs(now - int(timestamp)) > tolerance_seconds:
        return False
    try:
        key = base64.b64decode(secret[len("whsec_"):] if secret.startswith("whsec_") else secret, validate=True)
    except (ValueError, binascii.Error):
        return False
    raw = body.encode("utf-8") if isinstance(body, str) else body
    expected = base64.b64encode(hmac.new(key, f"{message_id}.{timestamp}.".encode("utf-8") + raw, hashlib.sha256).digest()).decode("ascii")
    for entry in signatures.split(" "):
        version, _, value = entry.partition(",")
        if version == "v1" and value.isascii() and hmac.compare_digest(value, expected):
            return True
    return False


def parse_billing_alert(
    *,
    secret: str,
    headers: "dict[str, str] | object",
    body: str | bytes,
    tolerance_seconds: int = 300,
    now_seconds: int | None = None,
) -> dict[str, object]:
    """Verify a billing alert delivery, then parse it. Raises ``ValueError`` when the signature does not hold."""
    if not verify_standard_webhook(secret=secret, headers=headers, body=body, tolerance_seconds=tolerance_seconds, now_seconds=now_seconds):
        raise ValueError("Mirabase billing alert signature is invalid or too old")
    payload: dict[str, object] = json.loads(body)
    return payload
