"""Where a LangGraph item lives in a Mirabase Space.

An item ``(namespace, key)`` is one JSON file: ``<root>/<label>/<label>/.../<key>.json``. Mirabase compares names
case-insensitively (NFKC and case folding), and LangGraph's labels and keys are case-sensitive, so every name is
encoded: lowercase ASCII letters, digits, ``-`` and ``_`` stay as they are, and every other UTF-8 byte becomes ``%XX``
(uppercase hex). Two different labels never encode to names Mirabase would treat as the same, and the encoding can be
read back, which is how ``list_namespaces`` works. ``integrations/testing/langgraph-paths.json`` pins the mapping; the
TypeScript store (``@mirabase/langgraph``) uses the same one, so both can share a Space.

A key whose encoded name would pass Mirabase's 255-byte limit for a name is stored as ``~<sha256 prefix>.json``; the
file still records the exact key, and ``get`` checks it. A namespace label that long is refused.
"""

from __future__ import annotations

import hashlib
from collections.abc import Sequence

DEFAULT_ROOT = "/langgraph"
SUFFIX = ".json"
_KEEP = frozenset(b"abcdefghijklmnopqrstuvwxyz0123456789-_")
_NAME_MAX_BYTES = 255
_HEX = "0123456789ABCDEF"


class PathError(ValueError):
    """A namespace or key that cannot become a Mirabase path."""


def encode(text: str) -> str:
    return "".join(chr(byte) if byte in _KEEP else f"%{_HEX[byte >> 4]}{_HEX[byte & 15]}" for byte in text.encode())


def decode(name: str) -> str | None:
    """The label an encoded name came from, or ``None`` when the name is not one this store writes."""
    out = bytearray()
    index = 0
    while index < len(name):
        char = name[index]
        if char == "%":
            pair = name[index + 1 : index + 3]
            if len(pair) != 2 or any(c not in _HEX for c in pair.upper()):
                return None
            out.append(int(pair, 16))
            index += 3
            continue
        if ord(char) > 127 or ord(char) not in _KEEP:
            # Mirabase may report a name in another case than it was written; the encoding never has uppercase
            # letters outside escapes, so lowering is safe.
            lowered = char.lower()
            if len(lowered) != 1 or ord(lowered) > 127 or ord(lowered) not in _KEEP:
                return None
            char = lowered
        out.append(ord(char))
        index += 1
    try:
        return out.decode()
    except UnicodeDecodeError:
        return None


def check_root(root: str) -> str:
    if not root.startswith("/") or root.endswith("/") or "//" in root:
        raise PathError(f"root must be an absolute Mirabase path without a trailing slash, got {root!r}")
    return root


def namespace_dir(root: str, namespace: Sequence[str]) -> str:
    parts = [root]
    for label in namespace:
        name = encode(label)
        if len(name) > _NAME_MAX_BYTES:
            raise PathError(
                f"namespace label {label[:40]!r}... is too long: {len(name)} bytes encoded, Mirabase takes 255"
            )
        parts.append(name)
    return "/".join(parts)


def key_name(key: str) -> str:
    if key == "":
        raise PathError("key cannot be empty")
    name = encode(key) + SUFFIX
    if len(name) <= _NAME_MAX_BYTES:
        return name
    return "~" + hashlib.sha256(key.encode()).hexdigest()[:40] + SUFFIX


def item_path(root: str, namespace: Sequence[str], key: str) -> str:
    return f"{namespace_dir(root, namespace)}/{key_name(key)}"


def namespace_of(root: str, path: str) -> tuple[str, ...] | None:
    """The namespace of an item file under ``root``, or ``None`` when ``path`` is not one this store wrote."""
    prefix = root + "/"
    if not path.lower().startswith(prefix.lower()) or not path.endswith(SUFFIX):
        return None
    segments = path[len(prefix) :].split("/")
    if len(segments) < 2:
        return None
    labels = [decode(segment) for segment in segments[:-1]]
    if any(label is None or label == "" for label in labels):
        return None
    return tuple(label for label in labels if label is not None)
