from __future__ import annotations

import asyncio
import json
from collections.abc import Iterable, Iterator
from datetime import UTC, datetime
from typing import Any

from langgraph.store.base import (
    BaseStore,
    GetOp,
    Item,
    ListNamespacesOp,
    MatchCondition,
    Op,
    PutOp,
    Result,
    SearchItem,
    SearchOp,
    validate_op_namespace,
)
from mirabase import Mirabase, MirabaseNotFoundError

from ._paths import DEFAULT_ROOT, SUFFIX, check_root, item_path, namespace_dir, namespace_of
from ._shared import SEARCH_QUERY_MAX_CHARS, fit

# The service's limit on hits for one search.
_SEARCH_MAX_HITS = 50
_FORMAT = "mirabase.langgraph.item/1"


def _now() -> datetime:
    return datetime.now(UTC)


def _instant(value: Any) -> datetime:
    if isinstance(value, str):
        try:
            parsed = datetime.fromisoformat(value)
        except ValueError:
            return datetime.fromtimestamp(0, UTC)
        return parsed if parsed.tzinfo is not None else parsed.replace(tzinfo=UTC)
    return datetime.fromtimestamp(0, UTC)


def _matches(value: Any, condition: Any) -> bool:
    """LangGraph's filter: exact match, nested objects, and ``$eq``, ``$ne``, ``$gt``, ``$gte``, ``$lt``, ``$lte``."""
    if isinstance(condition, dict):
        if any(name.startswith("$") for name in condition):
            return all(_compare(value, name, wanted) for name, wanted in condition.items())
        return isinstance(value, dict) and all(_matches(value.get(name), wanted) for name, wanted in condition.items())
    if isinstance(condition, (list, tuple)):
        return (
            isinstance(value, (list, tuple))
            and len(value) == len(condition)
            and all(_matches(a, b) for a, b in zip(value, condition, strict=True))
        )
    return bool(value == condition)


def _compare(value: Any, operator: str, wanted: Any) -> bool:
    if operator == "$eq":
        return bool(value == wanted)
    if operator == "$ne":
        return bool(value != wanted)
    if operator in ("$gt", "$gte", "$lt", "$lte"):
        try:
            left, right = float(value), float(wanted)
        except (TypeError, ValueError):
            return False
        return {"$gt": left > right, "$gte": left >= right, "$lt": left < right, "$lte": left <= right}[operator]
    raise ValueError(f"unsupported filter operator {operator}")


def _namespace_matches(namespace: tuple[str, ...], condition: MatchCondition) -> bool:
    pattern = tuple(condition.path)
    if len(namespace) < len(pattern):
        return False
    pairs = (
        zip(namespace, pattern, strict=False)
        if condition.match_type == "prefix"
        else zip(reversed(namespace), reversed(pattern), strict=False)
    )
    return all(wanted == "*" or label == wanted for label, wanted in pairs)


class MirabaseStore(BaseStore):
    """LangGraph's long-term memory store (``BaseStore``) on Mirabase files.

    Each item is a JSON file at ``<root>/<namespace...>/<key>.json`` in the client's Space (pin the client, or pass
    ``space``, to keep users apart). ``get``, ``put`` and ``delete`` read, write and delete that file; ``search`` with
    a ``query`` uses Mirabase's search inside the namespace's directory, so items are found by meaning without an
    embedder of your own; ``search`` without a query lists the directory, newest first. Every version of an item is
    kept by Mirabase (``mb.files.versions(path)``).

    Item files are left out of memory distillation (``memory_exclude``) unless ``distill_memories=True``.

    Cost: ``put`` is a read and a write (the read keeps ``created_at``); ``search`` is one request plus one read per
    item it returns or filters out. No TTL (``supports_ttl`` is false). ``index=False`` on ``put`` is recorded in the
    file, and the item is left out of query searches (``get`` and a search without a query still return it).
    """

    supports_ttl: bool = False

    def __init__(
        self,
        client: Mirabase,
        *,
        root: str = DEFAULT_ROOT,
        space: str | None = None,
        distill_memories: bool = False,
    ) -> None:
        self._client = client
        self.root = check_root(root)
        self.space = space
        self.distill_memories = distill_memories

    def __repr__(self) -> str:
        return f"MirabaseStore(root={self.root!r}, space={self.space!r})"

    def batch(self, ops: Iterable[Op]) -> list[Result]:
        results: list[Result] = []
        for op in ops:
            validate_op_namespace(op)
            if isinstance(op, GetOp):
                results.append(self._get(op.namespace, op.key))
            elif isinstance(op, PutOp):
                self._put(op)
                results.append(None)
            elif isinstance(op, SearchOp):
                results.append(self._search(op))
            elif isinstance(op, ListNamespacesOp):
                results.append(self._list_namespaces(op))
            else:
                raise ValueError(f"unknown operation {type(op).__name__}")
        return results

    async def abatch(self, ops: Iterable[Op]) -> list[Result]:
        # The SDK is synchronous; one worker thread per batch keeps the event loop free.
        return await asyncio.to_thread(self.batch, list(ops))

    # -- reading and writing one item -------------------------------------------------------------------------------

    def _load(self, path: str) -> dict[str, Any] | None:
        try:
            content = self._client.files.read(path, space=self.space)
        except MirabaseNotFoundError:
            return None
        try:
            document = json.loads(content.data)
        except ValueError:
            return None
        if (
            not isinstance(document, dict)
            or document.get("format") != _FORMAT
            or not isinstance(document.get("value"), dict)
        ):
            return None
        return document

    @staticmethod
    def _item(document: dict[str, Any]) -> Item:
        return Item(
            namespace=tuple(document["namespace"]),
            key=document["key"],
            value=document["value"],
            created_at=_instant(document.get("created_at")),
            updated_at=_instant(document.get("updated_at")),
        )

    @staticmethod
    def _search_item(document: dict[str, Any], score: float | None) -> SearchItem:
        return SearchItem(
            namespace=tuple(document["namespace"]),
            key=document["key"],
            value=document["value"],
            created_at=_instant(document.get("created_at")),
            updated_at=_instant(document.get("updated_at")),
            score=score,
        )

    def _get(self, namespace: tuple[str, ...], key: str) -> Item | None:
        document = self._load(item_path(self.root, namespace, key))
        # A long key is stored under its hash: the file says which key it holds.
        if document is None or document.get("key") != key or tuple(document.get("namespace", ())) != namespace:
            return None
        return self._item(document)

    def _put(self, op: PutOp) -> None:
        path = item_path(self.root, op.namespace, op.key)
        if op.value is None:
            try:
                self._client.tree.delete(path, space=self.space)
            except MirabaseNotFoundError:
                pass
            return
        previous = self._load(path)
        now = _now().isoformat()
        document = {
            "format": _FORMAT,
            "namespace": list(op.namespace),
            "key": op.key,
            "value": dict(op.value),
            "created_at": now if previous is None else previous.get("created_at", now),
            "updated_at": now,
        }
        if op.index is False:
            # LangGraph's ``index=False``: readable by ``get`` and by listing, never returned by a query search.
            document["searchable"] = False
        self._client.files.write(
            path,
            json.dumps(document, ensure_ascii=False, sort_keys=True) + "\n",
            content_type="application/json",
            space=self.space,
            memory_exclude=None if self.distill_memories else True,
        )

    # -- search and listing -----------------------------------------------------------------------------------------

    def _files_under(self, directory: str) -> list[dict[str, Any]]:
        try:
            nodes = list(self._client.tree(directory, recursive=True, space=self.space))
        except MirabaseNotFoundError:
            return []
        return [node for node in nodes if node.get("kind") == "file" and node["path"].endswith(SUFFIX)]

    def _search(self, op: SearchOp) -> list[SearchItem]:
        directory = namespace_dir(self.root, op.namespace_prefix)
        wanted = op.offset + op.limit
        found: list[SearchItem] = []
        by_query = bool(op.query and op.query.strip())
        for path, score in self._candidates(directory, op.query, wanted, op.filter is not None):
            document = self._load(path)
            if document is None or tuple(document["namespace"])[: len(op.namespace_prefix)] != op.namespace_prefix:
                continue
            if by_query and document.get("searchable") is False:
                continue
            if op.filter and not all(_matches(document["value"].get(k), v) for k, v in op.filter.items()):
                continue
            found.append(self._search_item(document, score))
            if len(found) >= wanted:
                break
        return found[op.offset : wanted]

    def _candidates(
        self, directory: str, query: str | None, wanted: int, filtered: bool
    ) -> Iterator[tuple[str, float | None]]:
        if query and query.strip():
            # One passage per file, and room for the ones a filter drops.
            limit = min(_SEARCH_MAX_HITS, max(1, wanted * (3 if filtered else 1)))
            hits = self._client.search(
                fit(query, SEARCH_QUERY_MAX_CHARS),
                path=directory,
                limit=limit,
                max_per_entry=1,
                space=self.space,
            )
            seen: set[str] = set()
            for hit in hits:
                path = hit.get("path")
                if path is None or path in seen or not path.endswith(SUFFIX):
                    continue
                seen.add(path)
                yield path, hit.get("score")
            return
        nodes = self._files_under(directory)
        nodes.sort(key=lambda node: node.get("modified_at") or node.get("updated_at") or "", reverse=True)
        for node in nodes:
            yield node["path"], None

    def _list_namespaces(self, op: ListNamespacesOp) -> list[tuple[str, ...]]:
        namespaces: set[tuple[str, ...]] = set()
        for node in self._files_under(self.root):
            namespace = namespace_of(self.root, node["path"])
            if namespace is None:
                continue
            if op.match_conditions and not all(_namespace_matches(namespace, c) for c in op.match_conditions):
                continue
            namespaces.add(namespace[: op.max_depth] if op.max_depth is not None else namespace)
        return sorted(namespaces)[op.offset : op.offset + op.limit]
