# Examples

Unless a step names an example's directory, run the commands on this page from the repository root.

## Before you start

Every example needs a running engine and its address and key in your shell. The [starter](../docs/self-hosting.md#starter) is the quickest:

```bash
docker compose -f compose.quickstart.yml up -d --wait
eval "$(docker compose -f compose.quickstart.yml exec -T engine node dist/starter/main.js env)"   # http://127.0.0.1:4010
```

To work on Mirabase itself, use the source stack instead (`pnpm install`, then `pnpm dev:stack` and `eval "$(scripts/dev/stack.sh env)"`, on `http://127.0.0.1:4379`); [Projects](#projects) lists the `.env.dev` step it needs first.

## Quickstart scripts

| File | What it shows |
|---|---|
| `quickstart.sh` | The whole quickstart with curl and jq: versions, diff, revert, a branch merged into main, search, answer (`bash examples/quickstart.sh`; without an LLM the answer step prints `answer_not_configured`) |
| `quickstart.mjs` | Write, conditional edit, revert and search with the TypeScript SDK (`pnpm --filter @mirabase/sdk build && node examples/quickstart.mjs`) |
| `quickstart.py` | The same with the Python SDK (`pip install ./sdk-python && python3 examples/quickstart.py`) |
| `mcp.json` | An MCP client configuration for the starter (`http://127.0.0.1:4010`; use `4379` for the source stack) |

## Projects

Small projects you can run in a few minutes, each with a README, a `.env.example` and one command. The framework
integrations they use are in [integrations/](../integrations/README.md).

| Example | Stack | Shows | One command |
| --- | --- | --- | --- |
| [core-loop](core-loop/) | TypeScript and Python SDKs | Write a file, store a conversation, a context pack for a task, a cited answer | `pnpm start`, `uv run --env-file .env main.py` |
| [chat-with-your-files](chat-with-your-files/) | Next.js, Vercel AI SDK | Streamed answers with citations (path and version), uploads | `pnpm start` |
| [branch-review](branch-review/) | Node, Vercel AI SDK | An agent works on a branch; review the diff; merge | `pnpm start` |
| [per-user-memory](per-user-memory/) | Node, Vercel AI SDK | A Space per end user (`ext:` ids), memory middleware | `pnpm start` |
| [research-assistant](research-assistant/) | Python, LlamaIndex | Cited answers, a versioned report file | `uv run --env-file .env research.py` |
| [mcp-setup](mcp-setup/) | MCP | Claude Code, Cursor, VS Code, Claude Desktop configs; prompt pack | `pnpm start` |
| [coding-agent-memory](coding-agent-memory/) | Node, TypeScript SDK | Project memory for a coding agent: decision records as versioned files, pinned preferences, a cited "why did we choose X?" | `pnpm start` |

From the repository root, once, in this order:

```sh
pnpm install                                      # 1. the core workspace (needed to pack the SDK)
node examples/scripts/setup.mjs                   # 2. pack the SDK, build the integrations, install the examples
node examples/stub-model/server.mjs &             # 3. the stand-in model on the host, http://127.0.0.1:4414/v1
```

Then start an engine and load its address and key as in [Before you start](#before-you-start). The starter has its own
stand-in model inside Compose; the one from step 3 is for the examples that call a chat model themselves (the chat app,
the memory middleware). With the source stack, write `.env.dev` before `pnpm dev:stack`, so that the engine uses the
stand-in model too:

```sh
test -e .env.dev || cp examples/stub-model/env.dev.example .env.dev
pnpm dev:stack && eval "$(scripts/dev/stack.sh env)"
```

If you already have a `.env.dev`, the first line leaves it alone: add the lines of `examples/stub-model/env.dev.example`
to it yourself, or keep your own model settings.

Then in each example: `cp .env.example .env`, put in `MIRABASE_API_URL` and `MIRABASE_API_KEY` from your shell, and
run its command.
Each example works in a Space of its own, so your default Space stays as it was (the MCP smoke test writes one file
to the default Space). The Python examples need [uv](https://docs.astral.sh/uv/).

**About the stub model.** Answers and memory distillation need a chat model. `examples/stub-model` stands in for one
with no key and no cost: it quotes the best matching evidence sentence, and keeps every user sentence as a memory. It
is not a language model; citations, versions, streaming, memory provenance and isolation are real, the wording is
not. With a real model, put its variables in `.env.dev` instead (see [Configuration](../docs/configuration.md#models)).

Ports: the examples use 3413 (chat app), 3414 (its e2e run), 3415 (memory bot over HTTP) and 4414 (stub model).
To run `pnpm dev:stack` beside another stack, set the ports named at the top of `scripts/dev/stack.sh`.
