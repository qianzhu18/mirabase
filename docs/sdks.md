# SDKs and CLI

Use Mirabase from TypeScript, Python, Go, the command line and Claude Code. The SDKs and the CLI use the `/v2` API; the Claude Code plugin connects over `/mcp`. All of them see the same files and versions. They read a tenant API key from `MIRABASE_API_KEY` and the address from `MIRABASE_API_URL`; the TypeScript and Python SDKs also take both as options (`apiKey` / `api_key`, `baseUrl` / `base_url`). `@mirabase/sdk` on npm and `mirabase` on PyPI are at 0.4.0, published before this repository was opened; the steps below build the SDKs from this checkout, which is newer.
For the [starter](self-hosting.md#starter), run `eval "$(docker compose -f compose.quickstart.yml exec -T engine node dist/starter/main.js env)"` from the repository root in the shell that runs your client (`http://127.0.0.1:4010`); for the one-machine Compose stack, `eval "$(./scripts/self-host.sh client-env)"` (`http://127.0.0.1:4010`); for the source stack, `eval "$(scripts/dev/stack.sh env)"` (`http://127.0.0.1:4379`).

## TypeScript

Source in `sdk/`; Node.js 20.3 or newer, ESM only, no runtime dependencies.

In the repository (building needs Node.js 24 and pnpm, as in [CONTRIBUTING.md](../CONTRIBUTING.md#set-up-your-environment)):

```bash
corepack enable pnpm
pnpm install && pnpm --filter @mirabase/sdk build
export MIRABASE_SDK_DIR="$PWD/sdk"
```

Then, from your project directory in the same shell:

```bash
npm install "$MIRABASE_SDK_DIR"
```

```ts
import { Mirabase } from "@mirabase/sdk";

const mb = new Mirabase(); // reads MIRABASE_API_KEY and MIRABASE_API_URL
await mb.files.write("/notes/plan.md", "# Plan\n\nWe ship on Friday.\n");
const hits = await mb.search("when do we ship?");
```

The full guide, including streaming answers, conversations and memory, is [sdk/README.md](../sdk/README.md).

## Python

Source in `sdk-python/`; Python 3.11 or newer, no dependencies. From the repository root (from another directory, give the path to `sdk-python`):

```bash
python3 -m venv .venv && . .venv/bin/activate
python -m pip install ./sdk-python
```

```python
from mirabase import Mirabase

mb = Mirabase()  # reads MIRABASE_API_KEY and MIRABASE_API_URL
mb.files.write("/notes/plan.md", "# Plan\n\nWe ship on Friday.\n")
hits = mb.search("when do we ship?")
```

The full guide is [sdk-python/README.md](../sdk-python/README.md).

## Go

Source in `sdk-go/`; Go 1.23 or newer, standard library only. It covers files, Spaces, entries, retrieval, conversations and memories, but not yet branches, versions or proposals. Installation and the list of what it covers are in [sdk-go/README.md](../sdk-go/README.md).

## CLI

`clients/mirabase-cli` is a Go program (Go 1.27 or newer, see its `go.mod`) that mounts a Space as a directory (FUSE: macFUSE on macOS, libfuse on Linux), syncs a directory without FUSE (`mirabase sync`), and manages branches. A release candidate is on npm for macOS and Linux (amd64 and arm64): `npm install -g @mirabase/cli@next` installs it with the binary for your platform, and you run it as `mirabase` instead of `bin/mirabase` below. You can also build it from this checkout. A mount works on a branch, which it opens unless you pass `--branch`; changes reach main only when you merge that branch (`mirabase branch merge`).

From the repository root, with the engine's address and key loaded as above, build it and sync a directory with the `default` Space. `sync` needs nothing else: it pulls the Space, then watches the directory and pushes your changes (`--once` stops after the first pass). Like a mount, it pushes to a branch, which it opens unless you pass `--branch`; the changes reach main when you merge it (below):

```bash
cd clients/mirabase-cli && go build -o bin/mirabase ./cmd/mirabase
bin/mirabase sync ~/mirabase --space default
```

A mount needs FUSE (macFUSE on macOS, libfuse on Linux) and works on a branch:

```bash
bin/mirabase branch list --space default
bin/mirabase mount ~/mirabase-branch --space default   # runs until you unmount; opens a branch unless --branch is given
```

The mount logs the branch it works on. Stop it with Ctrl-C, or with `bin/mirabase unmount ~/mirabase-branch` from another shell. To bring the changes to main, run `bin/mirabase branch merge <branch> --message "..." --space default`.

It reads `MIRABASE_API_KEY` (required), `MIRABASE_API_URL`, `MIRABASE_SPACE` and `MIRABASE_STATE_DIR`. Run `bin/mirabase` without arguments for the full usage.

## Agent plugin

The Claude Code plugin lives in its own repository, [mirabase/skills](https://github.com/mirabase/skills): the MCP server, skills that tell the agent what to store and when, and hooks that save the conversation so that memories can be distilled from it. Add it from Claude Code with `/plugin marketplace add mirabase/skills`, then `/plugin install mirabase@mirabase`. It needs Node.js 18 or newer on `PATH` for the hooks, and reads the address and the key from the environment Claude Code starts in: for a self-hosted engine set both `MIRABASE_API_URL` (without it the plugin talks to Mirabase Cloud) and `MIRABASE_API_KEY`, the agent's own key and not the root key. [MCP](mcp.md#claude-code) has the steps. For Codex, paste the section in its [codex/AGENTS.md](https://github.com/mirabase/skills/blob/main/codex/AGENTS.md) into your project's `AGENTS.md`.

## Framework integrations

Integrations for the Vercel AI SDK, LangChain and LangGraph (TypeScript and Python), LlamaIndex, the OpenAI Agents SDK (TypeScript and Python), Mastra and CrewAI, and MCP install assets, are in `integrations/`. They are released with the SDKs under the same version and take the SDK of their own minor version: from 0.11.0 on they are on npm (`@mirabase/vercel-ai`, `@mirabase/langchain`, `@mirabase/langgraph`, `@mirabase/mastra`, `@mirabase/openai-agents`, `@mirabase/mcp`, `@mirabase/migrate`) and PyPI (`mirabase-langchain`, `mirabase-langgraph`, `mirabase-llamaindex`, `mirabase-crewai`, `mirabase-openai-agents`). Until 0.11.0 is published, build them from this repository (see [integrations/README.md](../integrations/README.md)). Runnable projects that use them are in [examples/](../examples/README.md), with a stand-in model so that answers and memory work without a model key.
