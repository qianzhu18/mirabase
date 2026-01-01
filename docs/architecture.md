# Architecture

How the engine, the workers and storage fit together. For operators and contributors.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/overview-dark.svg">
  <img alt="Architecture: callers, the Mirabase API, a Space with its four layers (a file system, a knowledge base, memory and the context compiler), workers, optional models, and storage." src="assets/overview-light.svg" width="720">
</picture>

What an agent puts in is stored and then processed into the shapes it takes out: the original with its versions, searchable knowledge, memories with sources, and a context pack for the task. Three kinds of clients use one API. A Space holds four layers over the same data, each built from the one before it: the file system (paths, versions, branches); the knowledge extracted from it (chunks, vectors, full text, tables); memory, where the provenance record ties each memory to a file version and a sentence; and the context compiler, which packs all three into what one task needs. Workers do the parsing, indexing, extraction and lifecycle sweeps in the background; models are optional. Data lives in the main database, the vector index and the object store; the [starter](self-hosting.md#starter) keeps all three in PostgreSQL and on a local disk.

One engine process can serve the API and run the workers. In larger deployments they scale separately (`MIRABASE_ROLE`).

## Components

| Component | Role | Required |
|---|---|---|
| Engine | One Node.js program (`apps/mirabase-engine`). The same image runs the HTTP API, the workers, or both (`MIRABASE_ROLE`). | Yes |
| Main database | PostgreSQL 17 (required software): tenants, files, versions, chunks, memories, keys, the job queue. Row-level security isolates tenants. The `vector` extension is not required. | Yes |
| Vector index | Qdrant, for indexed dense retrieval (`MIRABASE_SEARCH_PROJECTION_STORE=qdrant`). Without it, `pg` with `MIRABASE_PG_DENSE_SEARCH=on` searches exactly inside the engine up to `MIRABASE_PG_DENSE_MAX_POINTS` chunks per scope (the starter), and `off` is lexical only; responses say when a search was degraded. | Recommended past the starter's limits |
| Object store | For original files and large content: S3-compatible (`s3`), or a local directory on one machine (`local`, the starter). | Yes |
| Model providers | Embeddings, reranking and an LLM, reached over HTTP. OpenAI-compatible endpoints work for embeddings and the LLM, including local servers. | Optional; see [Configuration](configuration.md#models) |

There is no separate message broker: jobs are rows in the main database. Workers claim them with leases; when a worker dies its lease expires and another worker retries the job, and fencing stops a worker that lost its lease from committing results. Idle workers poll for new jobs; set `MIRABASE_JOB_NOTIFY_DATABASE_URL` to wake them at once through PostgreSQL notifications.

## Request path

1. The API authenticates the key, resolves its principal and scope, and sets the tenant for every SQL statement.
2. A write stores the original, then creates the version and its processing job in one PostgreSQL transaction. Files go to the object store; the originals of texts, URLs and conversations go where `MIRABASE_CAPTURE_ORIGIN_STORE` says (local disk by default). Uploads that are never completed are cleaned up periodically (`MIRABASE_ORPHAN_UPLOAD_CLEANUP_*`).
3. Small text written to main is searchable at once from a short-lived copy. Workers parse, chunk, embed and index the version, then distill memories when an LLM is configured.
4. Retrieval runs lexical and dense candidate searches, fuses them, applies the key's scope again, reranks, and returns passages with their version and offsets.
5. Answers are generated from those passages; citations that do not point to a passage are removed, and an answer with no supported citation abstains.

### The core loop

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/core-loop-dark.svg">
  <img alt="The core loop: a write creates a version that is searchable at once; workers index it, extract knowledge and memories, and record their provenance; edits, deletes, restores and purges carry through to the memories; a sweep retires stale memories and reports the rest." src="assets/core-loop-light.svg" width="720">
</picture>

- **Write.** Every write of new content creates an immutable version. Small text is searchable by its words on the next request; workers then parse and index it (chunks, vectors, full text).
- **Extract and record.** Workers extract knowledge and memories with the chat model and write one provenance row per supporting sentence: the memory, the file version, the quote and where it sits in the text. How many sources and mentions back a memory is the number of its rows (its evidence count). Each row also records how the memory came to change: `updates` when one memory replaces another, `forgets` when a request to forget in a conversation takes effect, and `forgotten` when a memory is forgotten through the API (`extends` and `derives` are reserved). Links between memories are a separate view: with memory linking on (`MIRABASE_MEMORY_LINKING=on`), `GET /v2/memories/{memory_id}/related` reports `updates`, `extends`, `derives`, `contradicts`, `supports` and `merged_from`.
- **Edit.** Each quote is looked for in the new version. A quote that is still there moves to the new version without a model call; one that is gone marks its row stale, and the memory stays in use until the next extraction replaces it in the same transaction, so readers never see a gap; if no replacement comes, the grace period below retires it.
- **Delete, restore.** Deleting the file suspends its memories (hidden from every read, nothing removed). Restoring it brings the same memories back, with the same ids, without a model call.
- **Purge.** Purging the file removes its provenance rows. A memory only this file supported is deleted; one another file still supports stays, without this source.
- **Forgetting.** A sweep runs in the background (every minute; the two reporting rules every hour) and never calls a model. A row that stayed stale past the grace period (`MIRABASE_MEMORY_STALE_GRACE_MINUTES`, 6 hours by default) retires its memory, keeping it as history. A memory whose sources are all gone is reported, and deleted only with `MIRABASE_MEMORY_FORGETTING=apply`. A memory nobody has used for a long time is reported only, and only with `MIRABASE_MEMORY_FORGET_UNUSED=report`; it is never deleted for that reason. A memory forgotten through the API (`DELETE /v2/memories/{memory_id}`) is hidden at once and can be restored for 30 days (`MIRABASE_DEVELOPER_FORGOTTEN_RETENTION_DAYS`); the same sweep erases it once that time is over.

### A search or an answer

```mermaid
%%{init: {"theme": "base", "themeVariables": {"fontSize": "15px", "primaryColor": "#fafaf8", "primaryTextColor": "#141414", "primaryBorderColor": "#b9b9b5", "lineColor": "#5b7fa8", "clusterBkg": "#f4f4f1", "clusterBorder": "#8a8a8f", "edgeLabelBackground": "#f4f4f1", "tertiaryColor": "#f4f4f1", "actorBkg": "#fafaf8", "actorBorder": "#8a8a8f", "actorTextColor": "#141414", "signalColor": "#5b7fa8", "signalTextColor": "#5b7fa8", "labelBoxBkgColor": "#e3e7ee", "labelBoxBorderColor": "#27486f", "labelTextColor": "#141414", "loopTextColor": "#5b7fa8", "noteBkgColor": "#e3e7ee", "noteTextColor": "#141414", "noteBorderColor": "#27486f", "activationBkgColor": "#e3e7ee", "actorLineColor": "#8a8a8f"}}}%%
flowchart TB
  subgraph FIND["FIND"]
    direction LR
    Q["`**Question**
    search, context or answer`"] --> K["`**Check the key**
    capabilities, Spaces, roots`"] --> C["`**Find candidates**
    words, vectors, memories`"]
  end
  subgraph CHECK["CHECK AND PACK"]
    direction LR
    A["`**Recheck every hit**
    access, current version`"]:::accent --> R["`**Rank and pack context**
    within the token budget`"]
  end
  subgraph OUT["RESULT"]
    direction LR
    S["`**search**
    ranked hits`"]
    P["`**context**
    packed context`"]
    G["`**answer**
    generate from the pack`"] --> T{"`**Supported
    citation?**`"}
    T -- yes --> Y["`**Answer**
    every citation names path@version`"]
    T -- no --> N["`**Abstain**
    no supported citation`"]
  end
  FIND --> CHECK
  R --> S
  R --> P
  R --> G
  classDef accent fill:#e3e7ee,stroke:#27486f,stroke-width:2px,color:#141414
```

Candidates are only leads: before anything is returned, each one is checked again in the main database for access and for being the current version. A file merged from a branch is cited at its previous version until the merged version is indexed (usually seconds); `files.stat(...).knowledgeState === "indexed"` tells you when. Every citation in an answer names a path, a version and a position; citations without a supporting passage are removed, and an answer left with none abstains. A search returns the ranked hits, and a context request the packed context.

### An agent on a branch

```mermaid
%%{init: {"theme": "base", "themeVariables": {"fontSize": "15px", "primaryColor": "#fafaf8", "primaryTextColor": "#141414", "primaryBorderColor": "#b9b9b5", "lineColor": "#5b7fa8", "clusterBkg": "#f4f4f1", "clusterBorder": "#8a8a8f", "edgeLabelBackground": "#f4f4f1", "tertiaryColor": "#f4f4f1", "actorBkg": "#fafaf8", "actorBorder": "#8a8a8f", "actorTextColor": "#141414", "signalColor": "#5b7fa8", "signalTextColor": "#5b7fa8", "labelBoxBkgColor": "#e3e7ee", "labelBoxBorderColor": "#27486f", "labelTextColor": "#141414", "loopTextColor": "#5b7fa8", "noteBkgColor": "#e3e7ee", "noteTextColor": "#141414", "noteBorderColor": "#27486f", "activationBkgColor": "#e3e7ee", "actorLineColor": "#8a8a8f"}}}%%
sequenceDiagram
  autonumber
  participant A as Agent
  participant M as Mirabase
  participant R as Reviewer
  A->>M: Create a branch
  A->>M: Write files on the branch
  Note over A,M: main unchanged, not searchable yet
  A->>M: Request the merge
  rect rgb(227, 231, 238)
    M-->>R: Proposal with the diff
    alt Approve
      R->>M: Approve
      M-->>A: Merged versions (all or none, up to 1,000 paths)
    else Reject
      R->>M: Reject
      M-->>A: Rejected, main unchanged
    end
  end
```

The agent's changes stay on the branch and main does not change. When the agent's key may only propose changes (a member with `write_mode: proposal`), its merge request becomes a proposal; a reviewer reads the diff and approves or rejects it. A reviewer with write access can also merge the branch directly. A merge of up to 1,000 paths applies all of its changes or none; a larger one runs as a job in chunks (see [Concepts](concepts.md)). Files on a branch are not searchable until they are merged; merged files then go through the core loop.

### The context compiler

`POST /v2/retrieval/context` takes a task and a token budget (`budget_tokens`, 500 to 16,000; 2,500 by default with `render: "compact"`, which is the default render, and 4,000 by default with `render: "text"` or `render: "json"`) and returns one pack:

- **Sources.** Knowledge passages, memories, files the task names, recent changes, skills (`/.mirabase/skills/<name>/SKILL.md`, by name and description) and, for an agent's key, that agent's profile. Each source gets a share of the budget that depends on the kind of task; the response says which rules applied.
- **One check for everything.** Every candidate, whatever its source, goes through the same authorisation check against the main database before it is packed: the caller's capabilities, Spaces, directory and tag limits, and whether the item is still the current version (or was current at `as_of`).
- **Tiers.** `tier` chooses how hard the search works: `fast` uses lexical search only and calls no model, `standard` (the default) adds dense search and reranking, and `deep` considers twice as many candidates.
- **Detail by rank.** With `render: "compact"` (`detail: "graded"`) the best items are given whole: 4 on `fast`, 3 on `standard`, 6 on `deep`. The budget sets how many items get content: one for every 625 tokens, at most 6 in total, and never fewer than the tier's whole items (so `deep` has no room for more). Items beyond the whole ones come as focused excerpts: the paragraphs that match the task, or the memory attached to the item, with one paragraph on each side. An item with no matching paragraph is given whole. The rest are one-line pointers (path or entry id and version) that the caller can read on demand: at most 6, or 2 when the pack holds excerpts. At the default budget a `standard` pack is three whole items, one excerpt and two pointers. JSON and `render: "text"` give every item in full (`detail: "full"`), and so does the pack an answer is written from. Items with the same bytes as another file in the Space are marked `duplicate`.
- **Older values are marked.** Three kinds of item carry a marker in the pack, to help the model avoid presenting an old value as the current one: an item from a version that is no longer current, a memory that was replaced (shown with the current value next to it) and, when the task asks for the current state, an item that a newer source contradicts.
- **Knowledge items (optional).** With the knowledge layer on (`MIRABASE_KNOWLEDGE_MAP=on` and `MIRABASE_MEMORY_EVIDENCE=on`, both off by default), a passage whose content a document fact already covers is packed as that fact with its quoted sentence. With the knowledge layer on, sums, counts and averages over a stored table are computed by the engine, not by the model.
- **As of a time.** `as_of` (within the last 90 days) packs only the versions and memories that were current then; `search` and `answer` take it too.
- **Feedback.** The response carries a `pack_id`; `POST /v2/retrieval/context/{pack_id}/feedback` records which citations the agent used.
- **Sources in the pack.** Every item carries its entry and version, and its path when it has one, so an answer written from the pack cites path and version.

`search` returns ranked passages without packing, and `answer` writes from a context pack; both use the same candidate search and checks.

## Code map

Everything below is in `apps/mirabase-engine/src/` unless the path says otherwise. The engine is one package; its
top-level directories and entry-point files are its modules, grouped into layers. The pure building blocks (chunking, lexical analysis,
document parsing, the database transaction helper, retrieval policy, evidence locators, text boundaries) are separate
packages under `packages/`, each with its own README and a strict layering of its own.

```mermaid
flowchart TB
  C["composition: developer-server.ts, developer-app.ts, app-shell.ts, server-runtime.ts, migrate*.ts"]
  D["delivery: cloud-api (HTTP /v2 and MCP), bootstrap, ops, starter"]
  P["pipelines: jobs, ingest, processing, consolidation, dreaming, knowledge, recall"]
  M["domain: tenancy, access, authority, spaces, paths, entries, branches, organization,<br/>memory, memory-store, tables, snapshots, change-feed, fresh-text, webhooks, imports, lifecycle, tree-jobs, experience"]
  E["engine container: engine.ts (createEngine, the Engine type)"]
  A["providers: adapters (models, parsers, the plugin registry), search-projection (vector index), recognition"]
  L["platform: db, migrations, observability, object-store, costs, request-logs, requests, developer-api (configuration), hosted-seam"]
  K["kernel: domain.ts, ids.ts, engine-error.ts, contract.ts, contracts, processing-contracts, memory-model, security, conversations, prompts, tuning"]
  C --> D --> P --> M --> E --> A --> L --> K
```

An arrow points from a layer to the layers it may import. A module may import its own layer and any layer below it.

### Layers and the dependency rule

`architecture.modules.json` (`featureReport.layers`) assigns every directory of the engine to one layer, and
`pnpm check:boundaries` enforces three rules:

1. **Every directory is placed.** A new directory under `apps/mirabase-engine/src/` fails the check until it is added
   to a layer. Choose the lowest layer whose imports it needs.
2. **No new upward imports.** An inner layer importing an outer one is an upward dependency. The ones that exist today
   are listed in `scripts/architecture/engine-upward-edges.json`; any other fails the check with the file and line of
   the import. The list only shrinks: removing the last import of a listed edge is welcome, and
   `node scripts/architecture/check-module-boundaries.mjs --update-upward-edges` rewrites the list. Adding a line to
   it needs a reason in the pull request.
3. **Nothing inner reaches delivery or composition** (`allowedReverseEdges: 0`): no module outside the delivery and
   composition layers imports them.

The packages are stricter. Their code sits in `domain`, `application`, `ports` and `adapters` folders (a package has
only the ones it needs); `domain`, `application` and `ports` may not import `adapters` or any external dependency,
`domain` and `ports` may not import `application`, and a package is imported only through its root export.

Two things a contributor should know before relying on the picture above:

- **The layers are not yet a clean onion.** The engine's modules still form one large group that imports each other
  in a cycle (`pnpm check:boundaries` prints it), mostly through the `Engine` container (`engine.ts`), which
  everything receives, and through port interfaces that are declared next to their implementations in `adapters/`.
  The rules above stop it from getting worse; untangling it is on the [roadmap](roadmap.md).
- **Directory names are historical.** `cloud-api/` holds the HTTP and MCP delivery of the API together with many of
  its use cases (`file-write.ts`, `memory-commands.ts`, ...). `developer-api/` holds the deployment configuration of the
  API (`config.ts`, `plans.ts`) and the API's integration test suite, not routes.

### Where to put new code

| You are adding | Put it in | Notes |
|---|---|---|
| A type, id, error or schema shared by several modules | the kernel (`contracts/`, `domain.ts`, `engine-error.ts`) | No I/O, no imports from other layers |
| A pure algorithm with no engine dependency (text, ranking, parsing) | a package under `packages/` | Imported through its root export only |
| A model provider for an existing port | a plugin, not a change to the engine | See [Add a model provider](#add-a-model-provider) |
| A built-in adapter (a new protocol for an existing port) | `adapters/` | Selected in the port's `create*FromEnv` |
| A rule about files, versions, paths, permissions or memories | the domain module that owns the table | Each table has one writer module, named in its header comment |
| A background step on every new version | `ingest/stage-*.ts` and `jobs/types.ts` | See the request lifecycle below |
| A retrieval source or ranking change | `recall/` (`recall/context-router/` for the context pack) | Candidates go through the one authorization recheck |
| An HTTP route | `cloud-api/resources/developer-*-routes.ts` | See [Add a /v2 route](#add-a-v2-route) |
| An MCP tool | `cloud-api/mcp/developer-tools.ts` | See [Add an MCP tool](#add-an-mcp-tool) |
| A database change | `migrations/` | See `apps/mirabase-engine/src/migrations/README.md` |
| A setting | the module that reads it, plus `docs/environment-variables.json` | Then `pnpm env:reference` |

### The request lifecycle in code

A write, from the HTTP request to an answer that cites it:

1. **Authenticate and scope.** `cloud-api/developer-routes.ts` mounts the `/v2` middleware: the key is checked in
   `access/auth/api-key.ts`, rate limits in `cloud-api/developer-limits.ts`, and every SQL statement runs with the
   tenant set (`packages/database`).
2. **Write.** `PUT /v2/spaces/{s}/files` is in `cloud-api/resources/developer-file-routes.ts`; the write itself is
   `cloud-api/file-write.ts`, which takes the Space lock (`cloud-api/space-write-transaction.ts`), resolves the path
   (`paths/`), and commits the Entry, its new version (`entries/`) and the first processing job together. The
   change is recorded in the change feed (`change-feed/feed.ts`); small text is copied to the fresh-text buffer
   (`fresh-text/buffer.ts`) so it is searchable at once.
3. **Jobs.** Jobs are rows in PostgreSQL. `jobs/worker-pool.ts` claims them with leases; `ingest/worker.ts` dispatches
   each stage listed in `jobs/types.ts`: `parse` (`ingest/stage-parse.ts`, parsers in `adapters/parsers.ts`, run in
   an isolated worker thread), `index` (`ingest/stage-index.ts`: chunks with `packages/chunking`, embeddings through
   the embedding port), `publish`, `projection` (`search-projection/worker.ts`, the vector index) and the side stages
   `summarize` and `distill`.
4. **Distill.** `ingest/stage-distill.ts` asks the distillation model for memories
   (`consolidation/entry-distillation.ts`) and writes one provenance row per supporting quote
   (`memory/provenance.ts`). A background sweep applies the forgetting rules (`memory/forgetting.ts`).
5. **Retrieve.** `POST /v2/retrieval/search`, `/context` and `/answer` are in
   `cloud-api/resources/developer-retrieval-routes.ts`. Candidates come from the lexical index, the vector index and
   memories (`recall/retrieval-candidates.ts`); the context compiler (`recall/context-router/route-context.ts`) plans
   the budget, rechecks every candidate against the main database and packs the result.
6. **Change and delete.** Edits, trash, restore and purge go through `lifecycle/`; the memories follow their
   provenance rows (see [The core loop](#the-core-loop)).

### The hosted seam

The open build is the engine as it is self-hosted. The hosted service adds billing, the multi-tenant console, teams
and sign-up on top, through two typed seams and nothing else:

- `cloud-api/hosted-extension.ts` is the HTTP half: hooks that `registerDeveloperRoutes` calls. `developer-app.ts`
  passes none.
- `hosted-seam/ports.ts` is the deep half: a few ports (usage charges, model-call admission, retention jobs) that are
  read when they are called. When no port is installed, each one behaves as "feature off".

`pnpm check:boundaries` fails if an open entry point reaches code that only the hosted service runs. Configuring a
hosted-only feature (for example `MIRABASE_DEVELOPER_BILLING=on`) in the open build stops startup with a message.

## Extending Mirabase

What can be extended without changing the engine: the HTTP API (`/v2`, described by `/v2/openapi.yaml`), the SDKs and
the CLI, the MCP server (`/mcp`, with toolsets), skills stored in a Space, the Claude Code plugin ([mirabase/skills](https://github.com/mirabase/skills)),
the change feed and webhooks, and model provider plugins. Adding a route, an MCP tool or a migration is a change to the
engine; the recipes below say which files to touch and which checks catch a step you missed. The two recipes with
code are tests in this repository, so they keep working as the code changes.

### Add a model provider

Embedding, rerank, answer, distillation, classification, OCR, speech recognition and web search are ports. A plugin is
an ES module that registers an implementation under a new name; the deployment loads it with
`MIRABASE_PROVIDER_PLUGINS` and selects it with the port's variable. This complete embedding plugin is
`apps/mirabase-engine/src/adapters/fixtures/example-embedding-plugin.mjs`:

<!-- example: apps/mirabase-engine/src/adapters/fixtures/example-embedding-plugin.mjs -->
```js
// An embedding provider plugin. Load it with MIRABASE_PROVIDER_PLUGINS=/absolute/path/to/this-file.mjs and select it
// with MIRABASE_EMBEDDING=example-trigrams. It hashes letter trigrams into a fixed number of dimensions, so it needs no
// network and no model: useful to try the plugin interface, not to rank by meaning.
import { createHash } from "node:crypto"

function embedOne(text, dimensions) {
  const vector = new Array(dimensions).fill(0)
  const padded = ` ${text.toLowerCase()} `
  for (let index = 0; index + 3 <= padded.length; index += 1) {
    const digest = createHash("sha256").update(padded.slice(index, index + 3)).digest()
    vector[digest.readUInt32BE(0) % dimensions] += 1
  }
  const norm = Math.hypot(...vector) || 1
  return vector.map((value) => value / norm)
}

export default {
  name: "example-trigrams",
  register(api) {
    api.embedding.register("example-trigrams", ({ env }) => {
      const dimensions = Number(env.MIRABASE_EXAMPLE_EMBED_DIM ?? "256")
      if (!Number.isInteger(dimensions) || dimensions < 8 || dimensions > 4096) {
        throw new Error("MIRABASE_EXAMPLE_EMBED_DIM must be an integer from 8 to 4096")
      }
      return {
        model: "example-trigrams-v1",
        dimensions,
        async embed(texts, _kind, signal) {
          signal?.throwIfAborted()
          return texts.map((text) => embedOne(text, dimensions))
        },
      }
    })
  },
}
```

```dotenv
MIRABASE_PROVIDER_PLUGINS=/opt/mirabase/plugins/example-embedding-plugin.mjs
MIRABASE_EMBEDDING=example-trigrams
```

`apps/mirabase-engine/src/adapters/registry/plugin-api.test.ts` loads that file through `MIRABASE_PROVIDER_PLUGINS`,
selects it and runs the conformance kit on it. The types for a TypeScript plugin (the plugin, the registration API,
the eight port interfaces and the conformance kit) are in one module,
`apps/mirabase-engine/src/adapters/registry/plugin-api.ts`; it is not a published package yet. The contract of each
port and the conformance kit are described in [Providers and plugins](providers.md).

### Add an MCP tool

Each tool of the developer MCP server is one definition in `cloud-api/mcp/developer-tools.ts`. `developerTool` turns
it into the entry of `tools/list` (annotations from `behavior`, JSON Schema from the zod `input`) and validates the
arguments before `run`. A real tool's `run` forwards one `/v2` request with `forward(context, ...)`, so authorization,
rate limits, audit and errors are those of the REST route and the tool adds no rules of its own. From
`apps/mirabase-engine/src/cloud-api/mcp/tool-recipe.test.ts`:

<!-- example: apps/mirabase-engine/src/cloud-api/mcp/tool-recipe.test.ts#mcp-tool -->
```ts
const echo = developerTool({
  name: "mira.example.echo",
  title: "Echo text",
  behavior: READS,
  group: "core",
  description: "Returns the text it was given. An example for contributors; not part of any tool list.",
  requiredCapability: "knowledge:read",
  lane: "read",
  input: z.object({ text: z.string().min(1).max(200).describe("Text to return.") }).strict(),
  output: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
  run: async (context, input) => developerToolSuccess(context.id, { text: input.text }),
})
```

To add it to the server:

1. Add the definition to `DEVELOPER_MCP_TOOLS` and its name to `DEVELOPER_MCP_TOOL_NAMES`, with a `group` from
   `DEVELOPER_MCP_TOOLSETS`.
2. Regenerate the tool list in the API description: run
   `apps/mirabase-engine/src/contract-tests/mcp-tool-spec.test.ts` with `-u`, then `npm --prefix schema run compile`.
3. Add the tool to `DevMcpToolName` in `schema/developer/mcp.tsp`. If a skill should use it, the skill and its tool
   catalog are in [mirabase/skills](https://github.com/mirabase/skills).
4. Run `apps/mirabase-engine/src/developer-api/mcp-routes.test.ts` (it checks every tool against its route) and
   `apps/mirabase-engine/src/cloud-api/mcp/token-budget.test.ts` (tool definitions are resent on every connection, so
   their size has a budget).

### Add a /v2 route

1. Describe the operation in TypeSpec under `schema/developer/` and compile (`npm --prefix schema run compile`).
2. Register the handler in the `register*Routes` function of the matching
   `cloud-api/resources/developer-*-routes.ts`; put the use case in its own module, not in the handler.
3. Check the capability with `requireCapability`, and take the Space write slot (`withSpaceWriteSlot`) in a write
   route that has a Space in its path.
4. Add the route to the route-table checks, which fail for a route they do not know:
   `apps/mirabase-engine/src/developer-api/write-root-guard.test.ts`,
   `apps/mirabase-engine/src/developer-api/read-root-guard.test.ts`,
   `apps/mirabase-engine/src/developer-api/space-write-slot.test.ts` and
   `apps/mirabase-engine/src/developer-api/key-metadata-scope.test.ts`.
5. Add an error code, if any, to the remediation table in `cloud-api/developer-remediation.ts`.

### Add a migration

Follow `apps/mirabase-engine/src/migrations/README.md`: migrations are numbered, checksummed and never edited after
release.

### Not extensible yet

There is no registry for file types (parsers), chunkers, storage drivers or memory kinds, and no processing hooks;
a new file type or memory kind is a change to the engine, so open an issue first. A separately versioned plugin
package, parser and chunker registries, memory kinds and hooks are planned ([roadmap](roadmap.md)).
