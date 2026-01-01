"""What the headers of a response said besides its body: request id, rate limit and token usage."""

from __future__ import annotations

import ipaddress
import socket
import urllib.parse
from dataclasses import dataclass
from typing import Any, Mapping

from ._errors import MirabaseConfigError


@dataclass(frozen=True)
class RateLimitInfo:
    """``RateLimit-*``: the request bucket this request drew from. Absent when the request had no valid key."""

    limit: int | None
    """Requests per minute, and the bucket's capacity."""
    remaining: int | None
    """Requests available right now."""
    reset_seconds: int | None
    """Seconds until the bucket is full again."""


@dataclass(frozen=True)
class TokenUsage:
    """``Mirabase-Tokens-*``, on deployments that sell prepaid tokens and only on responses of operations that charge.
    ``charged`` is final; ``reserved`` is held for model calls that settle after the response (the ledger has the final
    amount); ``remaining`` is the account's spendable balance after this request."""

    charged: int | None
    reserved: int | None
    remaining: int | None


@dataclass(frozen=True)
class ResponseMeta:
    """One HTTP response's headers, besides its body."""

    operation: str
    """The operation, such as ``Retrieval_answer``."""
    method: str
    status: int
    request_id: str | None
    """Quote it when you report a problem."""
    rate_limit: RateLimitInfo | None
    tokens: TokenUsage | None


class _ResultDict(dict[str, Any]):
    """A JSON object the API returned, with the response it came from. Behaves as the ``dict`` it is."""

    __slots__ = ("_mirabase_meta",)


class _ResultList(list[Any]):
    """A JSON array the API returned, with the response it came from. Behaves as the ``list`` it is."""

    __slots__ = ("_mirabase_meta",)


def _header_int(headers: Any, name: str) -> int | None:
    value = headers.get(name) if headers is not None else None
    if value is None:
        return None
    text = str(value).strip()
    if not text.lstrip("-").isdigit() or not text.isascii():
        return None
    return int(text)


def meta_from_headers(operation: Mapping[str, Any], status: int, headers: Any) -> ResponseMeta:
    limit = _header_int(headers, "RateLimit-Limit")
    remaining = _header_int(headers, "RateLimit-Remaining")
    reset = _header_int(headers, "RateLimit-Reset")
    charged = _header_int(headers, "Mirabase-Tokens-Charged")
    reserved = _header_int(headers, "Mirabase-Tokens-Reserved")
    left = _header_int(headers, "Mirabase-Tokens-Remaining")
    return ResponseMeta(
        operation=str(operation.get("id", "")),
        method=str(operation.get("method", "")),
        status=status,
        request_id=headers.get("X-Request-Id") if headers is not None else None,
        rate_limit=None if limit is None and remaining is None and reset is None else RateLimitInfo(limit, remaining, reset),
        tokens=None if charged is None and reserved is None and left is None else TokenUsage(charged, reserved, left),
    )


def with_meta(result: Any, meta: ResponseMeta) -> Any:
    """The parsed body, carrying its response's metadata when it is an object or an array."""
    if type(result) is dict:
        tagged: Any = _ResultDict(result)
    elif type(result) is list:
        tagged = _ResultList(result)
    else:
        return result
    tagged._mirabase_meta = meta
    return tagged


def response_meta(result: Any) -> ResponseMeta | None:
    """The request id, rate-limit state and token usage of the response a result came from, for results the API returned
    as a JSON object or array (most calls: ``answer``, ``context``, ``search``, ``files.write``,
    ``conversations.add``, ...). ``None`` for anything else, such as a file's bytes or a value the SDK built from several
    responses; pass ``on_response=`` to the client there.

        answer = mb.answer("What did we decide?")
        print(mirabase.response_meta(answer).tokens)
    """
    return getattr(result, "_mirabase_meta", None) if isinstance(result, (_ResultDict, _ResultList)) else None


_PRIVATE_V4 = (
    ipaddress.ip_network("127.0.0.0/8"),
    ipaddress.ip_network("10.0.0.0/8"),
    ipaddress.ip_network("172.16.0.0/12"),
    ipaddress.ip_network("192.168.0.0/16"),
)


def _literal_ip(host: str) -> ipaddress.IPv4Address | ipaddress.IPv6Address | None:
    try:
        return ipaddress.ip_address(host)
    except ValueError:
        pass
    # What the system resolver accepts as an IPv4 address without a lookup: `2852039166`, `0xa9.0xfe.0xa9.0xfe`.
    if host and all(part and (part.isdigit() or part.lower().startswith("0x")) for part in host.split(".")):
        try:
            return ipaddress.IPv4Address(socket.inet_aton(host))
        except (OSError, ValueError):
            return None
    return None


def _forbidden(ip: ipaddress.IPv4Address | ipaddress.IPv6Address) -> bool:
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        ip = ip.ipv4_mapped
    return ip.is_link_local or ip.is_unspecified


def _private(host: str, ip: ipaddress.IPv4Address | ipaddress.IPv6Address | None) -> bool:
    if ip is not None:
        if isinstance(ip, ipaddress.IPv6Address):
            return ip.is_loopback or ip in ipaddress.ip_network("fc00::/7")
        return any(ip in network for network in _PRIVATE_V4)
    if host == "localhost" or host.endswith((".localhost", ".local", ".internal")):
        return True
    # One label, such as a service name on a container network (`http://mirabase:4379`).
    return "." not in host


def usable_base_url(given: object, allow_insecure_http: bool = False) -> str:
    """The base URL the client sends to, or ``MirabaseConfigError``. ``https://`` anywhere; ``http://`` on hosts that stay
    private (loopback, private addresses, ``.localhost``, ``.local``, ``.internal``, one-label service names) unless
    ``allow_insecure_http``. Refuses other schemes, a user name or password (the key goes in ``api_key``), a query or
    fragment, and link-local addresses such as a cloud metadata service. The message never repeats the URL."""

    def refuse(why: str) -> MirabaseConfigError:
        return MirabaseConfigError("invalid_base_url", f"The base URL {why}.", "check_base_url")

    if not isinstance(given, str) or not given.strip():
        raise refuse("is empty")
    try:
        parts = urllib.parse.urlsplit(given.strip())
        parts.port  # noqa: B018 - raises on a malformed port
    except ValueError:
        raise refuse("is not a valid URL") from None
    scheme = parts.scheme.lower()
    if scheme not in ("http", "https"):
        raise refuse("must start with https:// or http://")
    if not parts.hostname:
        raise refuse("is not an absolute URL such as https://api.mirabase.io")
    if parts.username is not None or parts.password is not None:
        raise refuse("has a user name or password in it; pass the API key as api_key or MIRABASE_API_KEY instead")
    if parts.query or parts.fragment or given.strip().endswith(("?", "#")):
        raise refuse("has a query or fragment; give the address only")
    host = parts.hostname.lower().rstrip(".")
    ip = _literal_ip(host)
    if ip is not None and _forbidden(ip):
        raise refuse(f"points at {host}, a link-local or unspecified address")
    if scheme == "http" and not allow_insecure_http and not _private(host, ip):
        raise refuse(
            f"uses http:// on the public host {host}, which would send the API key unencrypted; "
            "use https://, or pass allow_insecure_http=True if this network is private"
        )
    netloc = parts.netloc.rsplit("@", 1)[-1]
    return urllib.parse.urlunsplit((scheme, netloc, parts.path, "", "")).rstrip("/")
