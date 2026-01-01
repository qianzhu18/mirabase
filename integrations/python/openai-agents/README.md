# mirabase-openai-agents

Mirabase for the [OpenAI Agents SDK](https://openai.github.io/openai-agents-python/) (Python): tools and a session
backed by Mirabase conversations. The TypeScript package is `@mirabase/openai-agents`.

Status: `0.11.0`, released with the SDKs under the same version. Tested with `openai-agents` 0.25.0 on Python 3.13. Apache-2.0.

## Install

From 0.11.0 on it is on PyPI:

```sh
pip install mirabase-openai-agents
```

Until 0.11.0 is published, build it from this checkout: see [Develop](../../README.md#develop).

## Use

```python
from agents import Agent, Runner
from mirabase import Mirabase
from mirabase_openai_agents import MirabaseSession, mirabase_tools

mb = Mirabase().space_for("user-42")
agent = Agent(name="Assistant", instructions="Answer from the user's files.", tools=mirabase_tools(mb))
result = Runner.run_sync(agent, "What did we decide?", session=MirabaseSession(mb, "chat-1"))
print(result.final_output)
```

## What is in it

| Name | What it does |
| --- | --- |
| `mirabase_tools(client, ...)` | The five Mirabase tools as `FunctionTool`s with strict schemas; requests run off the event loop. `branch`, `read_only`, `include`, `spaces`. |
| `MirabaseSession` | A `SessionABC`. The runner adds a turn's input and reply in two calls; the session stores them together as one conversation batch (memories are distilled from it). A new session object reads the most recent turns (20 by default, `max_batches`; one request each), and `skipped` lists the turns the read left out. `pop_item` re-stores the rest of the last batch (if storing fails after the batch was moved to the trash, `mb.entries.restore` brings it back); `clear_session` moves the batches to the trash. |

The session keeps user, assistant and system text; tool calls, tool results and reasoning are not stored, so a replayed
history stays valid. Only batches written by this package (or the LangChain history) are read back: the conversation's
text view escapes nothing, so the session writes its own encoding (a line inside a message that starts with `[` is
escaped, and each batch is marked with the number of messages and a digest of their roles) and leaves out a batch
without the mark or that does not match it, listing it in `session.skipped` (`reason` `no_mark` or `mark_mismatch`). A
message's text can therefore never come back as another message or another role. A session id is used without the
white space at its ends, as the service stores it. A user message whose run fails before a reply is kept in the session
object but not stored.

## Test

```sh
cd integrations/python/openai-agents && uv run --python 3.13 pytest
```

The tests run a real `Agent` with a scripted `Model` and tracing off: no network, no model calls.
