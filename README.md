<p align="center"><img src="docs/assets/brand/mirabase-banner-dark.webp" alt="Mirabase" width="600"></p>

<p align="center">
  <a href="https://github.com/mirabase/mirabase/actions/workflows/ci.yml"><img src="https://github.com/mirabase/mirabase/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/mirabase/mirabase/discussions"><img src="https://img.shields.io/github/discussions/mirabase/mirabase" alt="Discussions"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue.svg" alt="License: Apache-2.0"></a>
  <a href="https://discord.gg/6ABG3vbdn5"><img src="https://img.shields.io/badge/chat-Discord-5865F2.svg" alt="Discord"></a>
</p>

<p align="center"><a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.es.md">Español</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a> · <a href="README.de.md">Deutsch</a> · <a href="README.fr.md">Français</a></p>

**Mirabase is the open-source agentic Dropbox: one self-hosted engine that gives AI agents a file system, a knowledge base and long-term memory**, instead of a memory service, file storage and a RAG pipeline wired together. Agents write files and conversations over REST or MCP. Mirabase versions every write, indexes it for search, and extracts memories that each cite the file version and sentence they came from and follow the file when it changes ([how it compares](https://mirabase.io/compare)).

One call to the context compiler returns what a task needs within a token budget: in a LoCoMo test, 82% fewer input tokens than sending the whole conversation, at 96% of the accuracy ([Benchmarks](#benchmarks)). It runs on your own infrastructure, for agents that keep working files and remember decisions across sessions.

| You want to | Start with |
| --- | --- |
| Give Claude Code or Codex memory across sessions | [mirabase/skills](https://github.com/mirabase/skills): a Claude Code plugin, with an `AGENTS.md` section for Codex |
| Build an agent on the API | [Quickstart](#quickstart), then [Use from code](#use-from-code) |
| Run it on your own infrastructure | [Self-hosting](docs/self-hosting.md) |
| Move from Mem0, Zep or Letta | [@mirabase/migrate](integrations/migrate/) (early), which imports JSON you exported or saved from them |

> [!NOTE]
> Pre-release: 0.11.0 is not published yet, so the quickstart builds the engine from this checkout (10 to 15 minutes, once) and the API can still change. See [What is not here yet](#what-is-not-here-yet).

[Quickstart](#quickstart) · [Connect an agent](#connect-an-agent) · [How it works](#how-it-works) · [Benchmarks](#benchmarks) · [Docs](docs/README.md) · [Self-hosting](docs/self-hosting.md) · [Roadmap](ROADMAP.md)

<img alt="Terminal recording: the demo writes a file, edits it with If-Match, shows both versions, lists the memories extracted from the edited version and answers a question with a citation to that version." src="docs/assets/demo.gif" width="820">

<sub>The demo edits "Friday" to "Monday" in a file; both the extracted memories and the answer cite the edited version. Recorded with <code>docs/assets/record-demo.sh</code> using the starter and its stand-in model, at twice normal speed.</sub>

## Why Mirabase

- **Memory, files and a knowledge base in one engine.** Agents keep working files, searchable knowledge and long-term memory in one store behind one API (REST and MCP), instead of wiring a memory service, file storage and a RAG pipeline together.
- **Files with history.** Agents write files by path; every change creates an immutable version you can list, diff, and revert, alongside branches, snapshots, and trash. Mirabase parses text, Markdown, PDF, Office documents, and web pages, plus images and audio when you configure OCR and transcription.
- **Memories that cite their source.** Memories extracted from files and conversations cite their file version and source sentence; you can also write them directly. Extraction and answers require a model endpoint; the starter includes a stand-in model.
- **Memory that follows edits.** When a file changes, memories tied to unchanged sentences move to the new version immediately, while background jobs replace those from edited text. When a fact changes ("moved to Berlin" after "lives in Paris"), the old memory stays in history with `replaced_by`, and reads return the current value first.
- **A context compiler that cuts token costs.** One call to the context compiler, `POST /v2/retrieval/context`, compiles passages, memories, and files for a task within your token budget. In a LoCoMo test, it used 82% fewer input tokens than passing the whole conversation while keeping 96% of the accuracy ([Benchmarks](#benchmarks)).
- **Answers that abstain; forgetting you can undo.** `POST /v2/retrieval/answer` cites file versions and returns `status: "abstained"` when no stored content supports an answer. Forgetting a memory hides it immediately, and by default you can restore it within 30 days; erasing one is permanent.
- **Open, modular and easy to extend.** Apache-2.0. Models, embeddings, the reranker, OCR and transcription sit behind typed ports: use any OpenAI-compatible endpoint or Ollama, or add a plugin. Dense search runs in Qdrant, or inside PostgreSQL for small deployments; files go to S3-compatible storage or a local disk; and the SDKs, CLI and framework integrations are in this repository. See [Extending Mirabase](docs/architecture.md#extending-mirabase).

## Quickstart

Prefer not to run it yourself? [Mirabase Cloud](https://mirabase.io/?utm_source=github&utm_medium=readme&utm_campaign=oss) runs the same engine and API as a hosted service.

Prerequisites:

- Git
- Docker Engine 20.10 or later with Compose 2.24 or later (Docker Desktop, OrbStack or Colima on macOS; `docker-ce` with `docker-compose-plugin` on Linux), with 6 GiB of memory and 12 GB of free disk
- A Bash-compatible shell (on Windows, use WSL 2 with Docker Desktop integration; untested)
- `curl`, and `jq` for the key commands in [docs/mcp.md](docs/mcp.md)
- No model API key and no local Node.js installation are required to run it: the starter runs in Docker with a small local embedding model and a built-in stand-in answer model (the examples under [Use from code](#use-from-code) need Node.js 24 with pnpm, Python or Go). [What you need](docs/self-hosting.md#what-you-need) has the full list, and `./scripts/self-host.sh doctor --starter` checks it

No engine image is published yet, so the first start builds `mirabase-engine:local` from this checkout and takes 10 to 15 minutes (later starts reuse it; add `--build` after updating the checkout). It also downloads a small embedding model once (610 MiB), so search ranks by meaning without a key. Clone the repo, start the engine and database, and load the API URL and key into your shell:

```bash
git clone https://github.com/mirabase/mirabase.git && cd mirabase
docker compose -f compose.quickstart.yml up -d --wait
eval "$(docker compose -f compose.quickstart.yml exec -T engine node dist/starter/main.js env)"
```

From the first release on, [`scripts/install.sh`](scripts/install.sh) replaces the clone and the start with one command, `curl -fsSL https://raw.githubusercontent.com/mirabase/mirabase/main/scripts/install.sh | sh`: it downloads the latest release into `./mirabase`, uses the published engine image, starts the starter and prints the `eval` and demo lines to run next. It needs Docker, `curl` and `tar`, and does not use `sudo`.

Run the demo to see a write, an edit, the diff, extracted memories, and a cited answer:

```bash
docker compose -f compose.quickstart.yml exec engine node dist/starter/main.js demo
```

```text
1. Write /demo/launch.md
   version ver_9b70…
2. Edit "on Friday" to "on Monday" with If-Match: "ver_9b70…"
   version ver_b1d0…
3. History of /demo/launch.md: 2 versions in total, newest first: ver_b1d0…, ver_9b70…
   -We ship the Quokka release on Friday.
   +We ship the Quokka release on Monday.
4. Memories extracted from the file (processing runs in the background)
   "Tina owns the launch checklist."
     from /demo/launch.md @ ver_b1d0… (the edited version)
   "We ship the Quokka release on Monday."
     from /demo/launch.md @ ver_b1d0… (the edited version)
5. Answer: When do we ship the Quokka release?
   We ship the Quokka release on Monday. [c1]
   [c1] /demo/launch.md @ ver_b1d0…
```

In step 4, the extracted memories include the updated sentence and cite the new version (`ver_b1d0…`); step 5 cites that same version in its answer.

To try the REST API directly, write a file and search for it:

```bash
curl -fsS -X PUT "$MIRABASE_API_URL/v2/spaces/default/files?path=/notes/plan.md" \
  -H "Authorization: Bearer $MIRABASE_API_KEY" -H "Content-Type: text/markdown" \
  --data-binary 'We ship on Friday. Tina owns the launch.'

curl -fsS -X POST "$MIRABASE_API_URL/v2/retrieval/search" \
  -H "Authorization: Bearer $MIRABASE_API_KEY" -H "Content-Type: application/json" \
  -d '{"query": "who owns the launch"}'
```

The search response returns `/notes/plan.md` with the `version_id` from the write. If a command fails, check the engine logs with `docker compose -f compose.quickstart.yml logs engine`. If `up` stops with `port is already allocated`, another program holds port 4010: add `MIRABASE_PORT=4020` to a `.env` file next to `compose.quickstart.yml` and run `up` again. After changing `MIRABASE_PORT`, run the `eval` line again: it prints the address with the new port.

The starter's stand-in model answers by quoting the best-matching sentence, so versions and citations come from the engine while the answer wording comes from the stand-in. To connect a real model, export one provider key (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, …) or run Ollama, then run `./scripts/setup-models.sh`: it writes `.env`, restarts the engine and checks each model with a live call ([Configuration](docs/configuration.md#models)). Stop the starter with `docker compose -f compose.quickstart.yml down` (add `-v` to delete its data and key).

The starter is for trying Mirabase, not for real data: its database passwords are fixed and it speaks plain HTTP, so keep it on `127.0.0.1`; for real data use the [one-machine stack](docs/self-hosting.md#docker-compose-one-machine). `MIRABASE_API_KEY` from the `env` command is the root key: do not start coding agents from that shell, and give each agent its own key ([docs/mcp.md](docs/mcp.md#give-the-agent-its-own-key)).

## Use from code

Until 0.11.0 is published, install the SDKs from this checkout ([docs/sdks.md](docs/sdks.md)). The client automatically reads the starter URL and key loaded by the `env` command above.

**TypeScript**

```ts
import { Mirabase } from "@mirabase/sdk";

const mb = new Mirabase(); // reads MIRABASE_API_URL and MIRABASE_API_KEY

await mb.files.write(
  "/notes/plan.md",
  "# Plan\n\nWe ship on Friday. Tina owns the launch.\n",
  { waitSeconds: 10 },
);
const pack = await mb.context("when do we ship, and who owns it?", {
  budget_tokens: 2000,
  render: "compact",
});
console.log(pack.rendered?.text); // passages and memories, within 2,000 tokens
```

**Python**

```python
from mirabase import Mirabase

mb = Mirabase()  # reads MIRABASE_API_URL and MIRABASE_API_KEY

mb.files.write(
    "/notes/plan.md",
    "# Plan\n\nWe ship on Friday. Tina owns the launch.\n",
    wait_seconds=10,
)
pack = mb.context(
    "when do we ship, and who owns it?",
    budget_tokens=2000,
    render="compact",
)
print(pack["rendered"]["text"])  # passages and memories, within 2,000 tokens
```

## Connect an agent

The engine serves an MCP endpoint at `$MIRABASE_API_URL/mcp`. Give each agent its own key scoped to the Spaces and folders it needs ([docs/mcp.md](docs/mcp.md#give-the-agent-its-own-key)). Never put the root key in a long-lived client; it has full tenant privileges and can issue keys. With the agent's key in `AGENT_KEY`, add the server to your client:

**Claude Code**

```bash
claude mcp add --transport http mirabase "$MIRABASE_API_URL/mcp" \
  --header "Authorization: Bearer $AGENT_KEY"
```

**Codex** stores the environment variable name, not the key, so export `AGENT_KEY` in the shell where you start Codex:

```bash
codex mcp add mirabase --url "$MIRABASE_API_URL/mcp" --bearer-token-env-var AGENT_KEY
```

`/mcp?toolsets=core,memory` lists only the core and memory tools, cutting the tool definitions an agent loads per connection by about 40% ([Benchmarks](docs/benchmarks.md#mcp-tool-definition-tokens)). [docs/mcp.md](docs/mcp.md#connect-a-client) has the steps for Cursor, Claude Desktop and other clients, what each one needs installed, and the Claude Code plugin that saves conversations (use the plugin in place of the `claude mcp add` line above, not together with it). A self-hosted engine accepts API keys only: a connector that offers only OAuth sign-in cannot connect to it.

<details><summary>Let Claude Code or Codex set it up for you</summary>

Open Claude Code or Codex in an empty directory and paste this prompt:

```text
Clone https://github.com/mirabase/mirabase, change into the new mirabase directory and
read AGENTS.md. Set up Mirabase on this machine as its section "If you were asked to set
Mirabase up for someone" describes: check the prerequisites, start the starter stack with
Docker Compose, load the API URL and key, and run the demo.
Then ask me which MCP client I use and whether the agent may only read or also write.
Following docs/mcp.md, create a dedicated API key with that access and connect the client
to the local MCP server with it, then check that the client lists the server. Never put
the root key into a client configuration, and do not print keys in full.
Explain each step; if a command fails, stop and explain why.
```

</details>

## How it works

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/layers-dark.svg">
  <img alt="The four layers of a Space: an agent writes files and conversations; they are stored as versioned files, parsed and indexed into knowledge, and turned into memories that cite a file version and a sentence; the context compiler draws on all three and returns one cited context pack per task within a token budget." src="docs/assets/layers-light.svg" width="680">
</picture>

A Space has four layers over the same data, each built on the previous one:

1. **Versioned files**: paths, immutable versions, branches, and trash.
2. **Extracted knowledge**: each version parsed, chunked, and indexed for full-text and vector search, including tables.
3. **Memory with provenance**: facts from files and conversations, each citing a file version and sentence.
4. **Context compiler**: one cited pack per task drawn from all three layers, rechecked for caller access and fit to a token budget.

One 18-second film per layer, and one on what happens when a file is edited:

<img alt="Film: three agents share a Space, each with its own key and role. The coder writes code directly, the researcher's edit to the plan waits for approval, every change lands in the change feed, and a file is reverted to an earlier version." src="docs/assets/films/01-file-system.gif" width="820">

<img alt="Film: the optional knowledge map groups a Space's facts by topic, links files that name the same people and companies, marks a duplicate and a superseded contract, sums a table column without a model, and returns a fact citing launch.md at version 2." src="docs/assets/films/02-knowledge-base.gif" width="820">

<img alt="Film: chat lines become memories that quote their source. After a move from Berlin to Lisbon, the Berlin memory stays in history and reads return Lisbon; a request to forget a phone number hides it with an undo; a new session uses the saved preferences." src="docs/assets/films/03-memory.gif" width="820">

<img alt="Film: a task has more context than its 4,000-token budget, and POST /v2/retrieval/context compiles a cited context pack within it. On LoCoMo with Claude Haiku answering, 5,510 input tokens per question instead of 31,299 for the whole conversation, at 82.92% accuracy against 86.10%." src="docs/assets/films/04-context-compiler.gif" width="820">

<img alt="Film: launch.md is written at version 1 and is searchable right away; facts and memories are extracted, each citing version 1. Editing Friday to Monday moves the unchanged memory to version 2 and replaces the Friday one, so the answer to when we ship is Monday, citing launch.md at version 2." src="docs/assets/films/05-files-to-memory.gif" width="820">

Under the hood:

- **One engine process with roles.** A single Node.js engine (`apps/mirabase-engine`) serves `/v2`, `/mcp`, and background jobs; `MIRABASE_ROLE` selects `ingest`, `retriever`, `worker`, or all three when unset.
- **PostgreSQL for state and jobs.** PostgreSQL stores files, versions, chunks, memories, and the job queue, with row-level security between tenants and no separate message broker.
- **Originals and vectors.** Original files live in an object store or a local directory; dense vectors live in a vector index or, in the starter, PostgreSQL.
- **Models as HTTP endpoints.** Embedding, reranking, and chat models are optional and connect over HTTP.
- **Rechecked before return.** Search candidates are verified against PostgreSQL for caller access and current version before being returned.

**Why files.** Mirabase treats source files as the single source of truth, deriving versions, search passages, and memories from them. When you edit a policy file from 14 days to 30 days, memories citing unchanged sentences move to the new version immediately. Memories tied to changed text are re-distilled and replaced in a single transaction (or retired after a default 6-hour grace period if no update arrives). Deleting a file hides its memories, restoring it brings them back, and purging removes them unless another source still supports them.

For the memory lifecycle (write to forgetting), request path, repository layout, and extension recipes, see [docs/architecture.md](docs/architecture.md) (or [AGENTS.md](AGENTS.md) for coding agents).

## Benchmarks

LoCoMo, 1,540 questions:

| System | Accuracy |
| --- | --- |
| Mirabase (older v1 API, self-run) | 82.21% |
| MemOS | 80.76% |
| Mem0 | 64.20% |

All three systems ran in the same evaluation framework (EverOS) with the same answering model, gpt-4.1-mini, and were judged by gpt-4o-mini (for MemOS and Mem0, averaged with two additional judge models). Settings and caveats: [docs/benchmarks.md](docs/benchmarks.md).

### Input tokens

Compared with giving the model the whole conversation, Mirabase uses 82% fewer input tokens and keeps 96% of the accuracy (LoCoMo, Claude Haiku answering).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/token-chart-dark.svg">
  <img alt="Bar chart of input tokens per question on LoCoMo, Claude Haiku answering: whole conversation in the prompt, 31,299 tokens at 86.10% accuracy; Mirabase context (deep tier, 4,000-token budget), 5,510 tokens at 82.92% accuracy." src="docs/assets/token-chart-light.svg" width="820">
</picture>

| Setup (LoCoMo, Claude Haiku answering) | Accuracy | Input tokens per question |
| --- | --- | --- |
| Whole conversation in the prompt | 86.10% | 31,299 |
| Mirabase context (deep tier, 4,000-token budget) | 82.92% | 5,510 |

Input tokens include the full answer prompt: instructions, question, and context. The token comparison ran on this repository's `/v2` API (2026-12-02); the first table (1,540 questions) ran on the older v1 API. LoCoMo has no held-out split, and the harness and per-question outputs are not in this repository yet ([settings and caveats](docs/benchmarks.md)).

## Deploy

All four deployment options use the same image and migrations, differing only in drivers and replica counts. On a single machine, `./scripts/self-host.sh up` sets up and starts the full Docker Compose stack in one command. Until 0.11.0 is released, there is no published image, so Kubernetes and AWS require the image [built from this checkout](docs/self-hosting.md#build-the-image) and pushed to a reachable registry.

| | Starter | One machine | Kubernetes | AWS |
|---|---|---|---|---|
| For | Trying it out and development; not for real data | A small team, an internal tool | A company with a platform team | A team that wants its own cloud account |
| Runs | Engine, database and a small embedding model; originals on a local volume; search inside the database | Engine, database, vector index, object store, optional TLS proxy | API and worker replicas; your managed database and storage | Fargate services, a managed database, object storage, a load balancer |
| Start | [Three commands](#quickstart) | [`./scripts/self-host.sh up`](docs/self-hosting.md#docker-compose-one-machine) (or step by step: `init`, `docker compose up -d --wait`, then `docker compose run --rm -T bootstrap`) | [Two Secrets, then `helm install`](docs/self-hosting.md#kubernetes) | [Deploy the stack, then three one-time tasks](docs/self-hosting.md#aws) |
| Models | A small local embedding model and a stand-in answer model; no key | A small local embedding model; a chat model you add with `./scripts/self-host.sh models` | Endpoints you name in `config`; word-based search until then | Endpoints you name as stack parameters; word-based search until then |
| Limits | One process; dense search up to about 50,000 chunks per search scope, text-only search beyond | One machine; add worker processes | API and workers scale independently | Same as Kubernetes with `VectorIndexUrl`; without it, the Starter dense-search limit applies (about 50,000 chunks per scope) |
| Guide | [Starter](docs/self-hosting.md#starter) | [Docker Compose](docs/self-hosting.md#docker-compose-one-machine) | [Kubernetes](docs/self-hosting.md#kubernetes) | [AWS](docs/self-hosting.md#aws) |

<details><summary>Platform support</summary>

| Platform | Starter and Compose | Status |
|---|---|---|
| macOS, Apple silicon, Docker Desktop | Yes | Run by maintainers (starter and Compose) |
| Linux x86-64 | Yes | Run by the CI quickstart job on every change |
| Linux arm64 | Yes | Image is built for arm64; not tested end to end |
| Windows 11 with WSL 2 and Docker Desktop | Expected to work | Not tested |
| Kubernetes 1.28 or later | Helm chart | Rendered and validated in CI; CI installs it on a kind cluster with `values-minimal.yaml` only |

</details>

## Mirabase Cloud

Mirabase Cloud runs the same engine and API as a hosted service at [mirabase.io](https://mirabase.io). The engine sends no usage telemetry, and [docs/editions.md](docs/editions.md) covers the differences between self-hosting and the hosted service. A self-hosted deployment is not a trial: it has no storage or monthly-write quota unless you set one.

## Integrations

| Category | Included |
|---|---|
| Agent clients | MCP server at `/mcp`; configs and an installer for Claude Code, Codex, Cursor, Windsurf, VS Code and Claude Desktop ([integrations/mcp](integrations/mcp/)); an agent plugin with skills and hooks ([mirabase/skills](https://github.com/mirabase/skills)) |
| SDKs | TypeScript (`@mirabase/sdk`), Python (`mirabase`), Go, and a Go CLI that mounts and syncs a Space ([docs/sdks.md](docs/sdks.md#cli)) |
| TypeScript frameworks | Vercel AI SDK, LangChain.js, LangGraph.js, OpenAI Agents SDK, Mastra |
| Python frameworks | LangChain, LangGraph, LlamaIndex, OpenAI Agents SDK, CrewAI |
| Examples | Chat with your files, branch review, per-user memory, a research assistant, memory for a coding agent ([examples](examples/README.md)) |

See [docs/sdks.md](docs/sdks.md) to build the SDKs and CLI from this checkout, and [integrations/README.md](integrations/README.md) for framework adapters.

## Extending Mirabase

Mirabase can be extended through the HTTP API (`/v2`, described by `GET /v2/openapi.yaml` and, for agents, `GET /llms.txt`), the MCP server (`/mcp`, with toolsets and a smaller surface at `/mcp/lean`), skills stored in a Space, the Claude Code plugin ([mirabase/skills](https://github.com/mirabase/skills), set up in [docs/mcp.md](docs/mcp.md#claude-code)), the change feed and webhooks, and model provider plugins ([docs/providers.md](docs/providers.md)). [docs/architecture.md](docs/architecture.md#extending-mirabase) has the recipes and lists what is not extensible yet.

## What is not here yet

This is a pre-release: no version has been released from this repository yet, there is no web interface, and the API can change. The full list:

<details><summary>What is missing today</summary>

- **No release from this repository yet.** `@mirabase/sdk` 0.4.0 on npm and `mirabase` 0.4.0 on PyPI were published before this repository went public; the source here is newer, and its first release will be 0.11.0. Until then, build the SDKs from this checkout to stay in sync ([docs/sdks.md](docs/sdks.md)); the CLI and the MCP server have release candidates on npm (`npm install -g @mirabase/cli@next`, `npx @mirabase/mcp@next install`). There is no published engine image yet: the Compose files build it from this checkout.
- **No web interface.** Self-hosted deployments are operated through the API, the CLI and the SDKs.
- **No backup command for Kubernetes and AWS.** `./scripts/self-host.sh backup`, `restore` and `doctor` cover the starter and the one-machine stack; on Kubernetes and AWS, back up with your provider's snapshots ([self-hosting](docs/self-hosting.md#backups)).
- **Untested deployment targets.** CI installs the Helm chart on a kind cluster with `values-minimal.yaml` only; other values, such as the default with an object store and a vector index, have not been run on a cluster. Windows is untested.
- **Published benchmarks are earlier measurements.** The numbers in [docs/benchmarks.md](docs/benchmarks.md) do not yet meet every rule in [docs/measuring.md](docs/measuring.md): the LoCoMo runs have no held-out split, and the evaluation harness and per-question outputs are not in this repository yet. Re-runs following those rules will replace them.
- **The API is pre-1.0** and can change between minor versions ([docs/versioning.md](docs/versioning.md)).

</details>

## Roadmap and feature requests

Tell us what to build next. The public roadmap at [mirabase.io/roadmap](https://mirabase.io/roadmap) shows what is in progress, what is planned and what people have asked for; vote there for the directions you want. [docs/roadmap.md](docs/roadmap.md) lists the directions already decided.

- **Request a feature:** open a [feature request](https://github.com/mirabase/mirabase/issues/new?template=feature_request.yml). Describe the problem you are trying to solve first, then what you would like Mirabase to do.
- **Still an open question?** Start a discussion in [Ideas](https://github.com/mirabase/mirabase/discussions/categories/ideas).
- Changes to the public API or the data model go through the `rfc` process in [GOVERNANCE.md](GOVERNANCE.md).

## Contributing

Pull requests are welcome. For now an approved pull request is applied by a maintainer and closed with the label `landed`, with you credited as co-author ([why](CONTRIBUTING.md#how-approved-pull-requests-reach-main-for-now)). Read [CONTRIBUTING.md](CONTRIBUTING.md) for [where help is most wanted](CONTRIBUTING.md#where-help-is-most-wanted), what we do not accept, setup, tests to run, and how changes are reviewed; [triage.md](docs/community/triage.md) says how quickly issues and pull requests get an answer. If you use Claude Code or Codex, it reads [AGENTS.md](AGENTS.md): tell it what you want to build, and it starts with this repository's layout, commands, and rules.

## Community

- Questions, ideas and show-and-tell: [Discussions](https://github.com/mirabase/mirabase/discussions)
- Bugs and feature requests: [Issues](https://github.com/mirabase/mirabase/issues)
- Security reports: [SECURITY.md](SECURITY.md), never a public issue
- Chat with users and maintainers: [Discord](https://discord.gg/6ABG3vbdn5)
- Design tokens, components and the style guide of mirabase.io and the console: [mirabase/design-system](https://github.com/mirabase/design-system)
- Contributing: [CONTRIBUTING.md](CONTRIBUTING.md) · [Code of Conduct](CODE_OF_CONDUCT.md) · [Governance](GOVERNANCE.md)
- If Mirabase is useful to you, star the repository: it helps other people find it

## License

[Apache License 2.0](LICENSE). See also [NOTICE](NOTICE). The license does not cover the Mirabase name and logo: see [TRADEMARKS.md](TRADEMARKS.md).
