# @mirabase/mastra

Mirabase for [Mastra](https://mastra.ai) (`@mastra/core` 1.x): tools and a memory processor.

Status: `0.11.0`, released with the SDKs under the same version. Tested with `@mastra/core` 1.83.0. Apache-2.0.

## Install

From 0.11.0 on it is on npm (the SDK and the framework are peer dependencies, so they are named too):

```sh
npm install @mirabase/mastra @mirabase/sdk @mastra/core zod
```

Until 0.11.0 is published, build it from this checkout: see [Develop](../../README.md#develop).

## Use

```ts
import { Agent } from "@mastra/core/agent";
import { Mirabase } from "@mirabase/sdk/developer";
import { mirabaseMemory, mirabaseTools } from "@mirabase/mastra";

const mb = await new Mirabase().spaceFor("user-42");
const memory = mirabaseMemory({ client: mb, sessionId: "chat-1" });
const agent = new Agent({ id: "assistant", name: "Assistant", instructions: "Be brief.", model,
  tools: mirabaseTools({ client: mb }), inputProcessors: [memory], outputProcessors: [memory] });
const { text } = await agent.generate("What should I cook tonight?");
```

## What is in it

| Export | What it does |
| --- | --- |
| `mirabaseTools(options)` | The five Mirabase tools as `createTool` tools with Zod input schemas. |
| `MirabaseMemoryProcessor` / `mirabaseMemory(options)` | A Mastra `Processor`. `processInput` adds the Mirabase context pack as a system message; `processOutputResult` stores the user message and the reply as a conversation turn. Same rules as the Vercel AI middleware: never fails the call, `<` escaped in the context block, citation marks removed from the stored reply, `flush()`. |

Mastra's own `Memory` (threads, semantic recall, working memory) runs on a storage adapter; this processor is the
documented way to put an external memory in front of a model and does not replace Mastra threads. Use both if you
want Mastra's thread history and Mirabase's long-term memory.

## Test

```sh
pnpm --dir integrations --filter @mirabase/mastra test
```

The tests run a real Mastra `Agent` on the AI SDK's `MockLanguageModelV3`: no network, no model calls.
