# @mirabase/langgraph

Mirabase for [LangGraph.js](https://docs.langchain.com/oss/javascript/langgraph/stores): a
long-term memory store (`BaseStore`) whose items are versioned JSON files in a Mirabase Space, searchable by meaning
with no embedder of your own.

Status: `0.11.0`, released with the SDKs under the same version. Tested with `@langchain/langgraph` 1.7.5 and `@langchain/langgraph-checkpoint`
1.2.3 on Node 24. Apache-2.0.

## Why a package of its own

LangGraph's stores and savers ship as their own packages (`@langchain/langgraph-checkpoint-postgres`, ...) and build on
`@langchain/langgraph-checkpoint`, not on LangChain. This one does the same: its only peer dependencies are that
package and `@mirabase/sdk`.

## Install

From 0.11.0 on it is on npm (the SDK and the framework are peer dependencies, so they are named too):

```sh
npm install @mirabase/langgraph @mirabase/sdk @langchain/langgraph-checkpoint
```

Until 0.11.0 is published, build it from this checkout: see [Develop](../../README.md#develop).

## Use

```ts
import { Mirabase } from "@mirabase/sdk/developer";
import { MirabaseStore } from "@mirabase/langgraph";

const mb = new Mirabase(); // MIRABASE_API_KEY
const store = new MirabaseStore({ client: await mb.spaceFor("user-42") }); // one Space per end user
await store.put(["user-42", "memories"], "diet", { text: "Ada is vegetarian." });
await store.search(["user-42", "memories"], { query: "what does Ada eat?", limit: 3 });

const graph = builder.compile({ store }); // nodes read it as runtime.store
```

[examples/memory-graph.ts](examples/memory-graph.ts) is a graph that stores each message and recalls related ones for
the next.

## How LangGraph maps to Mirabase

| LangGraph | Mirabase |
| --- | --- |
| Item `(namespace, key)` | One file, `<root>/<namespace...>/<key>.json` (root `/langgraph`), in the client's Space or `space`. The file holds the namespace, key, value and timestamps. |
| `put` | Reads the file (to keep `createdAt`), then writes it. Every write is a new version: `mb.files.versions(path)` lists them. |
| `put(..., null)` / `delete` | Deletes the file (it goes to the Space's trash). Deleting a missing item is not an error. |
| `get` | Reads the file. |
| `search(prefix, { query })` | Mirabase search inside the prefix's directory (`path`), one passage per file, then a read of each file it returns; `filter` (exact values, nested objects, `$eq` `$ne` `$gt` `$gte` `$lt` `$lte`) is applied to the values. |
| `search(prefix)` without a query | Lists the directory, newest first, and reads files until `offset + limit` match. |
| `listNamespaces` | Lists the root recursively; `prefix`, `suffix` (with `*`), `maxDepth`, `limit`, `offset`. |

**Names.** Mirabase compares file names case-insensitively; LangGraph's labels and keys are case-sensitive. So every
label and key is encoded: `a`–`z`, `0`–`9`, `-`, `_` stay, every other UTF-8 byte becomes `%XX` (`Ada` is `%41da`).
A key whose encoded name passes 255 bytes is stored as `~<hash>.json` (the file records the key); a label that long
is refused (`PathError`). The Python store, `mirabase-langgraph`, uses the same layout, so both can share a Space
(`integrations/testing/langgraph-paths.json` pins it).

**Memory distillation is off for these files** (`memoryExclude`): they are your graph's own memory. Pass
`distillMemories: true` to let Mirabase also distill facts from them.

**`index: false`** on `put` is recorded in the file: the item is left out of `search` with a `query`, and `get` and
`search` without a query still return it. A field list indexes the whole value: Mirabase indexes the file, not
chosen fields. The flag governs this store's search only: the file is still in the Space, so `mb.search` and the
Mirabase tools can find it.

**Not supported.** TTL. No checkpoint
saver: a saver writes every step of every thread and lists them by checkpoint id; that is short-term state, better
kept in LangGraph's own savers, and it would make one versioned, indexed file per step.

**Cost.** `put` is two requests; `search` is one request plus one read per item it returns or filters out.

## Test

```sh
cd integrations && pnpm --filter @mirabase/langgraph test
```
