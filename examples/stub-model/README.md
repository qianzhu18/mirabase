# Stub model

A stand-in for an OpenAI-compatible chat model, so every example runs against the local API (`pnpm dev:stack`) with
no model key and no paid call. **It is not a language model.**

- Mirabase answers (`POST /v2/retrieval/answer`): it quotes the evidence sentence that shares the most words with the
  question, cited as `[cN]`. Citations, versions and streaming are real; the wording is not.
- Chat with Mirabase context (the memory middleware): it quotes the best-matching sentence of the
  `<mirabase_context>` block, or says it has nothing yet.
- Classification: a conversation is the user's own (`personal`), anything else is external material, so memories are
  distilled from conversations only.
  `STUB_MODEL_DOCUMENTS=on` (set by `compose.quickstart.yml`) also treats saved files as the user's notes: one memory
  per sentence.
- Memory distillation: every sentence a user said becomes a memory ("The user said: ...").
- Anything else that asks for JSON gets `{}`.

```sh
node examples/stub-model/server.mjs          # http://127.0.0.1:4414/v1, STUB_MODEL_PORT to change
```

Point the local API at it in `.env.dev` at the repository root, then run `pnpm dev:stack`:

```sh
LLM_BASE_URL=http://127.0.0.1:4414/v1
LLM_MODEL=stub-answer
LLM_API_KEY=stub-not-a-secret
MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS=0
MIRABASE_AUTO_SUMMARIZE_DELAY_SECONDS=0
MIRABASE_AUTO_DISTILL_DELAY_SECONDS=0
```

The last three lines start classification, summaries and memory distillation as soon as a write is searchable.
Without them the local stack waits 10, 10 and 30 seconds, as the hosted service does (one model call for a burst of
writes), so a conversation's memories appear about half a minute after it is stored.

The examples that call a chat model themselves (`branch-review`, `per-user-memory`) use it through
`OPENAI_BASE_URL=http://127.0.0.1:4414/v1` unless you give them a real `OPENAI_API_KEY`.
