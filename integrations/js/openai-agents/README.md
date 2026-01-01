# @mirabase/openai-agents

Mirabase for the [OpenAI Agents SDK](https://openai.github.io/openai-agents-js/) (TypeScript): tools and a
`Session` backed by Mirabase conversations. The Python package is `mirabase-openai-agents`.

Status: `0.11.0`, released with the SDKs under the same version. Tested with `@openai/agents` 0.22.0. Apache-2.0.

## Install

From 0.11.0 on it is on npm (the SDK and the framework are peer dependencies, so they are named too):

```sh
npm install @mirabase/openai-agents @mirabase/sdk @openai/agents
```

Until 0.11.0 is published, build it from this checkout: see [Develop](../../README.md#develop).

## Use

```ts
import { Agent, run } from "@openai/agents";
import { Mirabase } from "@mirabase/sdk/developer";
import { MirabaseSession, mirabaseTools } from "@mirabase/openai-agents";

const mb = await new Mirabase().spaceFor("user-42");
const agent = new Agent({ name: "Assistant", instructions: "Answer from the user's files.", tools: mirabaseTools({
client: mb }) });
const session = new MirabaseSession({ client: mb, sessionId: "chat-1" });
const result = await run(agent, "What did we decide about the launch?", { session });
console.log(result.finalOutput);
```

## What is in it

| Export | What it does |
| --- | --- |
| `mirabaseTools(options)` | The five Mirabase tools as function tools with `strict: true` schemas. Each returns JSON text. `branch`, `readOnly`, `include`, `spaces` as in every Mirabase integration. |
| `MirabaseSession` | Implements `Session` (`getSessionId`, `getItems(limit)`, `addItems`, `popItem`, `clearSession`). A turn (user message and reply) is stored as one conversation batch; memories are distilled from it. A new session object reads the most recent turns (20 by default, `maxBatches`; one request each), and `skipped` lists the turns the read left out. `popItem` re-stores the rest of the last batch (if storing fails after the batch was moved to the trash, `mb.entries.restore` brings it back); `clearSession` moves the batches to the trash. |

The session keeps user, assistant and system text. Tool calls, tool results and reasoning are not stored, so the
next run sees what was said, not how tools were used, which also keeps a replayed history valid. Only batches written by
this package (or the LangChain history) are read back: the conversation's text view escapes nothing, so the session
writes its own encoding (a line inside a message that starts with `[` is escaped, and each batch is marked with the
number of messages and a digest of their roles) and leaves out a batch without the mark or that does not match it,
listing it in `session.skipped` (`reason` `no_mark` or `mark_mismatch`). A message's text can therefore never come back
as another message or another role. A session id is used without the white space at its ends, as the service stores
it.

## Test

```sh
pnpm --dir integrations --filter @mirabase/openai-agents test
```

The tests run a real `Agent` with a scripted `Model` and tracing off: no network, no model calls.
