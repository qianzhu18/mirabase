# mirabase-langchain

Mirabase for [LangChain](https://python.langchain.com) (`langchain-core` 1.x): a retriever, a chat message history
backed by Mirabase conversations, a document loader, and tools. The TypeScript package is `@mirabase/langchain`.

Status: `0.11.0`, released with the SDKs under the same version. Tested with `langchain-core` 1.8.1 on Python 3.13. Apache-2.0.

## Install

From 0.11.0 on it is on PyPI:

```sh
pip install mirabase-langchain
```

Until 0.11.0 is published, build it from this checkout: see [Develop](../../README.md#develop).

## Use

```python
from mirabase import Mirabase
from mirabase_langchain import MirabaseChatMessageHistory, MirabaseLoader, MirabaseRetriever, create_mirabase_tools

mb = Mirabase()
docs = MirabaseRetriever(client=mb, k=5).invoke("when do we ship?")
print(docs[0].metadata["path"], docs[0].metadata["version_id"], docs[0].metadata["citation_id"])
history = MirabaseChatMessageHistory(mb.space_for("user-42"), "chat-1")
files = MirabaseLoader(mb, path="/notes").load()
tools = create_mirabase_tools(mb, read_only=True)
```

## What is in it

| Name | What it does |
| --- | --- |
| `MirabaseRetriever` | `mode="search"` (default): the best `k` passages (`path` narrows, `include_memory` adds memories). `mode="context"`: the pack `mb.context` builds within `budget_tokens`. A query over the 1,000 characters the service takes is cut to its end. Each `Document` has `metadata` `{source: "mirabase", citation_id, entry_id, version_id, title, path, space_id, score, url, modified_at, source_type}` and `id` `<version_id>#<citation_id>`. |
| `MirabaseChatMessageHistory` | `BaseChatMessageHistory` for `RunnableWithMessageHistory`. `add_messages` stores one conversation batch (searchable at once; memories are distilled from it); `messages` reads the session's most recent batches back oldest first (20 by default, `max_batches`; one request each on every new history object), then keeps in step with what the instance adds; `skipped` lists the batches the read left out; `clear` moves the batches to the trash. |
| `MirabaseLoader` | `BaseLoader`: one `Document` per file under `path` (or the one file it names), with the extracted text, so PDFs and other parsed formats load once processed. `branch`, `snapshot`, `filter`. A file without text (an image, an archive) or still being processed is left out and listed in `loader.skipped` (`reason` `no_text_view` or `processing`); it does not stop the load. |
| `create_mirabase_tools(client, ...)` | The five Mirabase tools as `StructuredTool`s with `response_format="content_and_artifact"`. `branch`, `read_only`, `include`, `spaces`. |

The history keeps role and text of human, AI and system messages. Tool calls and their results are not kept (a tool
result without the call that produced it would make the replayed history invalid), nor images or message ids (the API
has no structured read of a conversation yet). Only batches written by this package are read back: the conversation's
text view escapes nothing, so the history writes its own encoding (a line inside a message that starts with `[` is
escaped, and each batch is marked with the number of messages and a digest of their roles) and leaves out a batch
without the mark or that does not match it, listing it in `history.skipped` (`reason` `no_mark` or `mark_mismatch`). A
message's text can therefore never come back as another message or another role. A session id is used without the
white space at its ends, as the service stores it.

## Test

```sh
cd integrations/python/langchain && uv run --python 3.13 pytest
```

Tests run against the SDK's local fake API server (`sdk-python/tests/fake_server.py`): no network, no model calls.
