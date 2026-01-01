# @mirabase/langchain

Mirabase for [LangChain.js](https://js.langchain.com) (`@langchain/core` 1.x): a retriever, a chat message history
backed by Mirabase conversations, a document loader, and tools. The Python package is `mirabase-langchain`.

Status: `0.11.0`, released with the SDKs under the same version. Tested with `@langchain/core` 1.4.1. Apache-2.0.

## Install

From 0.11.0 on it is on npm (the SDK and the framework are peer dependencies, so they are named too):

```sh
npm install @mirabase/langchain @mirabase/sdk @langchain/core
```

Until 0.11.0 is published, build it from this checkout: see [Develop](../../README.md#develop).

## Use

```ts
import { Mirabase } from "@mirabase/sdk/developer";
import { MirabaseChatMessageHistory, MirabaseLoader, MirabaseRetriever, createMirabaseTools } from
"@mirabase/langchain";

const mb = new Mirabase();
const docs = await new MirabaseRetriever({ client: mb, k: 5 }).invoke("when do we ship?");
console.log(docs[0]?.metadata.path, docs[0]?.metadata.version_id, docs[0]?.metadata.citation_id);
const history = new MirabaseChatMessageHistory({ client: await mb.spaceFor("user-42"), sessionId: "chat-1" });
const files = await new MirabaseLoader({ client: mb, path: "/notes" }).load();
const tools = createMirabaseTools({ client: mb, readOnly: true });
```

## What is in it

| Export | What it does |
| --- | --- |
| `MirabaseRetriever` | `mode: "search"` (default): the best `k` passages by meaning (`path` narrows, `includeMemory` adds memories). `mode: "context"`: the pack `mb.context` builds within `budgetTokens`. A query over the 1,000 characters the service takes is cut to its end. Each `Document` has `metadata` `{ source: "mirabase", citation_id, entry_id, version_id, title, path, space_id, score, url, modified_at, source_type }` and `id` `<version_id>#<citation_id>`. |
| `MirabaseChatMessageHistory` | `BaseListChatMessageHistory`. `addMessages` stores one conversation batch (searchable at once; memories are distilled from it). `getMessages` reads the session's most recent batches back, oldest first (20 by default, `maxBatches`; one request each on every new history object), then keeps in step with what the instance adds. `skipped` lists the batches the read left out. `clear` moves the batches to the trash. |
| `MirabaseLoader` | One `Document` per file under `path` (or the one file `path` names), with the extracted text, so PDFs and other parsed formats load once processed. `branch`, `snapshot` and `filter` supported. A file without text (an image, an archive) or still being processed is left out and listed in `loader.skipped` (`reason` `no_text_view` or `processing`); it does not stop the load. |
| `createMirabaseTools(options)` | The five Mirabase tools as `DynamicStructuredTool`s, `responseFormat: "content_and_artifact"`: JSON for the model, the object as `artifact`. |

The history keeps role and text of human, AI and system messages. Tool calls and their results are not kept (a tool
result without the call that produced it would make the replayed history invalid), nor images or message ids: the API
has no structured read of a conversation yet, so messages are read back from the conversation's text view. Only batches
written by this package (or `MirabaseSession`) are read back: the conversation's text view escapes nothing, so the
history writes its own encoding (a line inside a message that starts with `[` is escaped, and each batch is marked with
the number of messages and a digest of their roles) and leaves out a batch without the mark or that does not match
it, listing it in `history.skipped` (`reason` `no_mark` or `mark_mismatch`). A message's text can therefore never come
back as another message or another role. A session id is used without the white space at its ends, as the service
stores it.

## Test

```sh
pnpm --dir integrations --filter @mirabase/langchain test
```
