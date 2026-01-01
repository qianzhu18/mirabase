# mirabase-langgraph

Mirabase for [LangGraph](https://docs.langchain.com/oss/python/langgraph/stores): a long-term
memory store (`BaseStore`) whose items are versioned JSON files in a Mirabase Space, searchable by meaning with no
embedder of your own.

Status: `0.11.0`, released with the SDKs under the same version. Tested with `langgraph` 1.2.24 and `langgraph-checkpoint` 4.3.2 on Python 3.13.
Apache-2.0.

## Why a package of its own

LangGraph's stores and checkpointers ship as their own packages (`langgraph-checkpoint-postgres`,
`langgraph-store-mongodb`, ...) and depend on `langgraph-checkpoint`, not on LangChain. This one does the same, so a
LangGraph app does not install the LangChain integration, and the LangChain integration does not pull in LangGraph.

## Install

From 0.11.0 on it is on PyPI:

```sh
pip install mirabase-langgraph
```

Until 0.11.0 is published, build it from this checkout: see [Develop](../../README.md#develop).

## Use

```python
from langgraph.graph import StateGraph
from mirabase import Mirabase
from mirabase_langgraph import MirabaseStore

mb = Mirabase()  # MIRABASE_API_KEY
store = MirabaseStore(mb.space_for("user-42"))  # one Space per end user
store.put(("user-42", "memories"), "diet", {"text": "Ada is vegetarian."})
store.search(("user-42", "memories"), query="what does Ada eat?", limit=3)

graph = builder.compile(store=store)  # nodes read it as runtime.store
```

[examples/memory_graph.py](examples/memory_graph.py) is a graph that stores each message and recalls related ones
for the next.

## How LangGraph maps to Mirabase

| LangGraph | Mirabase |
| --- | --- |
| Item `(namespace, key)` | One file, `<root>/<namespace...>/<key>.json` (root `/langgraph`), in the client's Space or `space=`. The file holds the namespace, key, value and timestamps. |
| `put` | Reads the file (to keep `created_at`), then writes it. Every write is a new version: `mb.files.versions(path)` lists them. |
| `put(..., None)` / `delete` | Deletes the file (it goes to the Space's trash). Deleting a missing item is not an error. |
| `get` | Reads the file. |
| `search(prefix, query=...)` | Mirabase search inside the prefix's directory (`path`), one passage per file, then a read of each file it returns; `filter` (exact values, nested objects, `$eq` `$ne` `$gt` `$gte` `$lt` `$lte`) is applied to the values. A file written a moment ago is already found by its words. |
| `search(prefix)` without a query | Lists the directory, newest first, and reads files until `offset + limit` match. |
| `list_namespaces` | Lists the root recursively; `prefix`, `suffix` (with `*`), `max_depth`, `limit`, `offset`. |
| `abatch` and the `a*` methods | The same calls on a worker thread. |

**Names.** Mirabase compares file names case-insensitively; LangGraph's labels and keys are case-sensitive. So every
label and key is encoded: `a`–`z`, `0`–`9`, `-`, `_` stay, every other UTF-8 byte becomes `%XX` (`Ada` is `%41da`).
A key whose encoded name passes 255 bytes is stored as `~<hash>.json` (the file records the key); a label that long
is refused (`PathError`). The TypeScript store, `@mirabase/langgraph`, uses the same layout, so both can share a Space
(`integrations/testing/langgraph-paths.json` pins it).

**Memory distillation is off for these files** (`memory_exclude`): they are your graph's own memory. Pass
`distill_memories=True` to let Mirabase also distill facts from them.

**`index=False`** on `put` is recorded in the file: the item is left out of `search` with a `query`, and `get` and
`search` without a query still return it. Any other `index` (field list) indexes the whole value: Mirabase indexes
the file, not chosen fields. The flag governs this store's search only: the file is still in the Space, so
`mb.search` and the Mirabase tools can find it.

**Not supported.** TTL (`supports_ttl` is false; `ttl=` raises `NotImplementedError`). No checkpointer: a checkpointer writes every step of every thread
and lists them by checkpoint id; that is short-term state, better kept in LangGraph's own checkpoint savers, and
it would make one versioned, indexed file per step.

**Cost.** `put` is two requests; `search` is one request plus one read per item it returns or filters out.

## Test

```sh
cd integrations/python/langgraph && uv run --python 3.13 pytest
```
