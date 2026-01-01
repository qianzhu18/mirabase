# Concepts

This page explains the parts of Mirabase and how they fit together. Terms are defined in the [Glossary](glossary.md).

## What Mirabase does

| Area | What you get |
|---|---|
| Files | Path-addressed files in Spaces. Tree operations, batch writes, multipart uploads (100 MiB per file by default; video has its own limit), trash and restore. |
| Versions | Every write of new content is a version. Diff, lineage, revert, version messages, change feed. |
| Branches | Branches with checkpoints, diff, rollback and merge: all at once or not at all up to 1,000 paths, in resumable chunks beyond. Proposals for review. |
| Retrieval | Hybrid lexical and dense search with optional reranking. The context compiler: one pack per task from passages, memories, named files, recent changes and skills, sized to a token budget. Answers that cite file versions and abstain without evidence. Reads as of an earlier time (`as_of`). |
| Memory | Memories distilled from files and conversations, with provenance, review, correction and forgetting; a memory you wrote or corrected can be undone within 30 minutes, and a forgotten one restored within 30 days. |
| Access | Principals for people and agents. API keys limited by capability, Space, tag and expiry; directory limits on a principal's Space membership. Audit events. |
| Integrations | MCP server, TypeScript, Python and Go SDKs, a Go CLI that can mount a Space, a Claude Code plugin, webhooks. |
| Operations | One container image, migrations as a separate step, Prometheus metrics, structured logs with redaction. |

## Tenant, Spaces and principals

A **tenant** is an account isolation boundary within an installation. Tenant-scoped data carries a tenant identifier, and the main database enforces the isolation with row-level security. Inside a tenant, data lives in **Spaces**. Every tenant has a `default` Space, and you can create more, for example one for each project, customer or end user.

A **principal** is who acts: a person or an agent. Each API key belongs to a principal, so every version, merge and memory change records who made it.

## API keys

Keys are bearer tokens (`Authorization: Bearer <key>`). The first key of a tenant is a root key. Other keys can be limited by:

- **capability**: `knowledge:read`, `knowledge:write`, `knowledge:manage`, `knowledge:answer`, `memory:confirm` (the OpenAPI document lists the capability each operation needs under `x-mirabase-capability`; a sixth, `memory:candidate`, can be granted but no operation requires it);
- **Space**: only some Spaces;
- **tag**: only files carrying given metadata;
- **expiry**.

To limit an agent to a directory, give the agent its own principal and set `read_root` or `write_root` on its Space membership (`PUT /v2/spaces/{space_id}/members/{principal_id}`); the limit applies to every key of that principal.

A key acts as its principal (`actor_id` when you create the key) and cannot carry more capabilities than the principal has. The principal also needs a role in each Space it uses (`viewer`, `editor` or `owner`; `PUT /v2/spaces/{space_id}/members/{principal_id}`). An agent editor's writes to files it did not create are either direct (`write_mode: direct`) or refused until sent as proposals that wait for review (`write_mode: proposal`); it always writes its own files directly.

Give every agent its own key with the narrowest scope it needs; [MCP](mcp.md#give-the-agent-its-own-key) shows the steps. Keys are stored as hashes; the token is shown once, when it is created.

## Files and versions

Files are addressed by Space and path (`/notes/plan.md`). Writing new content to a path creates a new **version**; writing identical bytes returns the existing one (`version_created: false`). Versions are immutable. You can list a file's versions, read any of them, diff two versions, revert to an earlier one, and follow a file's lineage across moves and renames.

Conditional writes prevent lost updates: a read returns an `ETag`, and a write that sends it back as `If-Match` fails with `412 precondition_failed` if the file changed in between; the error carries the latest version. A write without `If-Match` is applied whatever the current version is (the last write wins), so send the `ETag` whenever more than one writer can touch a file. Operations that accept an `Idempotency-Key` replay the first result when you retry with the same key and input, so a retried request does not create a second version; merging a branch requires one.

Deleted files go to the trash and can be restored until purged.

## Branches and proposals

An agent can work on a **branch** of a Space: it writes there, saves **checkpoints** (named snapshots of the branch's state), can roll back to one, and shows its changes as a **diff**. Files on a branch are not indexed: search, context and memory see a change once it is merged. A merge applies the whole branch or nothing; the exception is a branch too large to merge in one request (more than 1,000 paths), which is refused unless the request sends `Prefer: respond-async` and is then merged by a background job in chunks: it checks every path for conflicts before it writes anything, but if main changes while it runs it can stop part-way, and a new merge request continues with what is left. A **proposal** asks a person to review a change before it lands.

## Processing

Every file, and every conversation, text or URL you send, is stored as an **entry**. After a write, workers parse the file (text, Markdown, PDF, Office documents, images and audio when recognition is configured), split it into chunks with exact source offsets, embed them and index them. A write returns before this processing finishes, unless you ask it to wait (`Prefer: wait`). A text file of up to 64 KiB written to main is searchable at once from a short-lived copy; larger text, other formats and files merged from a branch become searchable once workers have processed them. `GET /v2/versions/{version_id}/status`, `GET /v2/jobs/{job_id}` and the entry's `processing` field report progress.

## Retrieval

- **search** returns ranked passages with the file, version and offsets they come from. It combines lexical (keyword) and dense (embedding) search, and reranks the results when a reranker is configured.
- **context** assembles a pack of evidence for a task within a token budget, ready to put in a prompt. With the default `render: "compact"` the budget is 2,500 tokens: the best items come in full, further ones as short excerpts, and the rest as one-line pointers the agent can read on demand ([Architecture](architecture.md#the-context-compiler)).
- **answer** writes an answer with an LLM. Every citation names the file version it used; when nothing the key can read supports an answer, it abstains instead of guessing (`status: "abstained"`, an empty `answer` and a `reason`).

All three accept `as_of`, a time in the last 90 days: they then return only the versions and memories that were current at that time. File reads, the tree and the memory list take it as a query parameter. Permissions are always those of now.

## Memory

Memories are short statements the system keeps about people, projects and decisions. They are distilled from the files you write and from the conversations you send (`POST /v2/spaces/{space_id}/ingest`, or the `mira.conversation.ingest` MCP tool), or written directly (`POST /v2/memories`, or `mira.memory.remember`). Each memory keeps its **provenance**, the text it came from, and can be reviewed, corrected or forgotten; writing or correcting a memory can be undone within 30 minutes (`POST /v2/memories/{memory_id}/undo`). Forgetting a memory (`DELETE /v2/memories/{memory_id}`) hides it from every read at once and keeps it for 30 days by default (set with `MIRABASE_DEVELOPER_FORGOTTEN_RETENTION_DAYS`). During that time `POST /v2/memories/{memory_id}/restore` brings it back; after it, the text is erased. `DELETE /v2/memories/{memory_id}?mode=erase` erases the text at once, and a memory kept for the whole account rather than a Space is always erased at once. Optional background consolidation ("dreams", off by default; `MIRABASE_MEMORY_DREAMING=on`) proposes merges and corrections that you can approve or reject.

## Events

Every change appears in the Space's change feed and activity, and can be delivered to your service with signed **webhooks** (enabled by setting `MIRABASE_DEVELOPER_WEBHOOK_SECRET_KEY`).
