# mirabase-llamaindex

Mirabase for [LlamaIndex](https://docs.llamaindex.ai) (`llama-index-core` 0.14): a retriever, a query engine that
answers with citations, a reader, and a long-term memory block for `Memory`.

Status: `0.11.0`, released with the SDKs under the same version. Tested with `llama-index-core` 0.14.26 on Python 3.13. Apache-2.0.

## Install

From 0.11.0 on it is on PyPI:

```sh
pip install mirabase-llamaindex
```

Until 0.11.0 is published, build it from this checkout: see [Develop](../../README.md#develop).

## Use

```python
from mirabase import Mirabase
from mirabase_llamaindex import MirabaseQueryEngine, MirabaseReader, MirabaseRetriever

mb = Mirabase()
response = MirabaseQueryEngine(client=mb).query("When do we ship?")
print(response, response.metadata["status"], [n.node.metadata["path"] for n in response.source_nodes])
nodes = MirabaseRetriever(mb, similarity_top_k=5).retrieve("launch owner")
documents = MirabaseReader(mb).load_data(path="/notes")
```

### Long-term memory for an agent

```python
from llama_index.core.memory import Memory
from llama_index.core.storage.chat_store.base_db import MessageStatus
from mirabase_llamaindex import MirabaseMemoryBlock

block = MirabaseMemoryBlock(mb.space_for("user-42"))  # one Space per end user
memory = Memory.from_defaults(session_id="chat-1", token_limit=40000, memory_blocks=[block])
response = await agent.run("What should I cook tonight?", memory=memory)
```

**Only messages that `Memory` flushes reach Mirabase.** LlamaIndex hands a memory block the messages it pushes out
of its short-term buffer, which happens when the buffer passes `token_limit * chat_history_token_ratio` tokens. A
short chat may never pass it, and whatever is still in the buffer when the process ends is lost to long-term memory.
Hand it over yourself at the end of a session:

```python
remaining = await memory.aget_all(status=MessageStatus.ACTIVE)  # still in the short-term buffer
await block.aput(remaining, session_id=memory.session_id)
```

Reading needs no flush: every `memory.get()` / `aget()` (and every agent step) asks Mirabase for the context of the
latest message, so a fresh process with an empty buffer recalls what earlier sessions stored, once Mirabase has
processed it. [examples/memory_chat.py](examples/memory_chat.py) runs both halves:

```sh
uv run --python 3.13 python examples/memory_chat.py session ada                      # chat, flush, hand over
uv run --python 3.13 python examples/memory_chat.py recall ada "What should I cook?"  # fresh process, new session
```

## What is in it

| Name | What it does |
| --- | --- |
| `MirabaseRetriever` | `BaseRetriever`. Nodes are cited passages with `score`; `metadata` has `path`, `title`, `citation_id`, `entry_id`, `version_id`. The LLM sees the path and citation id, not the internal ids; the embedder sees neither. `mode="context"` uses `mb.context`; `path` and `filter` (Mirabase's retrieval filter, such as `{"metadata": {"kind": "paper"}}`) narrow it. Plug it into `RetrieverQueryEngine` to answer with your own LLM. |
| `MirabaseQueryEngine` | `CustomQueryEngine` on Mirabase's answer endpoint: the text cites `[c1]`, `source_nodes` are the cited passages, `metadata["status"]` is `abstained` (with `reason`) when the files do not say. `filter` narrows the evidence. No LLM of your own needed. |
| `MirabaseMemoryBlock` | `BaseMemoryBlock[str]` for `Memory` ([memory docs](https://developers.llamaindex.ai/python/framework/module_guides/deploying/agents/memory/)). Reading: the latest message (`recent_messages`, default 1) is the task for `mb.context`; the pack comes back as a `<mirabase_context>` block (every `<` inside escaped) that `Memory` puts in the system message. Writing: `Memory` hands a block only the messages it flushes out of its short-term buffer (see above for the end of a session); they are stored as one Mirabase conversation under `Memory`'s session id, and Mirabase distills memories from them (`redact_secrets` on by default, `memory_instructions`). A failed or slow read (`recall_timeout`, 3 s) gives no context and a failed write is logged: memory never breaks the agent. Three failed reads in a row pause reading for 30 s. |
| `MirabaseReader` | `BaseReader`: one `Document` per file (extracted text; `id_` is the version id). `branch`, `snapshot`, `filter`. A file without text (an image, an archive) or still being processed is left out and listed in `reader.skipped` (`reason` `no_text_view` or `processing`); it does not stop the load. |

## Test

```sh
cd integrations/python/llamaindex && uv run --python 3.13 pytest
```
