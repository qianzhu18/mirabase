# Per-user memory

A chatbot for many users, each with a Space of their own named by your id for them (`mb.spaceFor("chat-user-42")`,
also reachable as `ext:chat-user-42`). The memory middleware from `@mirabase/vercel-ai` adds what Mirabase knows about
*this* user to the prompt and stores each turn in *their* Space; Mirabase distills memories in the background.
Each user id maps to its own Space, so one user's memories never appear in another's answers. In your application,
take the id from the authenticated session, never from the request body.

## Run it

```sh
# once, from the repository root: the local API, the stub model and the examples' setup (see examples/README.md)
cd examples/per-user-memory
cp .env.example .env               # fill in from your shell (examples/README.md, Before you start)
pnpm start                         # Alice and Bob talk to the bot; Alice's facts never reach Bob
pnpm serve                         # the same bot over HTTP: curl -s localhost:3415/chat -d '{"user":"alice","message":"Hi"}'
```

`pnpm e2e` checks it: Alice's second answer uses what she said, Bob's does not, a search in Bob's Space finds none of
Alice's words, and (waiting up to `MEMORY_WAIT_SECONDS`) Alice gets a distilled memory and Bob gets none of hers.

## The code that matters (`bot.ts`)

```ts
const client = await root.spaceFor(`chat-user-${userId}`);        // created on first use
const memory = mirabaseMemory({ client, sessionId: `chat-${userId}` });
const { text } = await generateText({ model: wrapLanguageModel({ model, middleware: memory }), prompt: message });
await memory.flush();                                               // storing runs in the background
```

The client `spaceFor` returns is pinned to the user's Space: its `search`, `context`, `answer`, `entries.list` and
`memories.list` read that Space only, which is how `demo.ts` checks that Bob's Space holds none of Alice's memories.
The middleware reads the context again for every new message, and reuses it only for the steps of one tool loop.

## Models

The chat model is OpenAI when `OPENAI_API_KEY` is set (`CHAT_MODEL`, default `gpt-5-mini`), otherwise the examples'
**stub model**, which quotes the best matching sentence of the Mirabase context; it is not a language model. Memory
distillation on the local stack also runs on the stub, which keeps every user sentence as a memory.

Measured on the local stack: `pnpm e2e` 100 to 175 s, of which the chat turns and isolation checks take 4 s and the rest
is waiting for background distillation (debounced and rate-limited per tenant). `MEMORY_WAIT_SECONDS=0 pnpm start`
skips the wait.
