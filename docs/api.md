# REST API

How to authenticate `/v2` requests, handle errors and retry writes safely. The developer API lives under `/v2`. The OpenAPI 3.1 document is `schema/tsp-output/developer/openapi.public.yaml` (generated from the TypeSpec in `schema/developer/`); a running server also serves it at `GET /v2/openapi.yaml`, and a short guide for models at `GET /llms.txt`.

## Resources

| Group | Paths | What it is for | OpenAPI tag |
|---|---|---|---|
| Spaces and members | `/v2/spaces`, `/v2/spaces/{id}/members` | Containers for files and memories, and who may use them | Spaces |
| Files and tree | `/v2/spaces/{id}/files`, `.../tree` | Files by path, versions, diff, revert, the file card (`.../files/card`: summary, outline, memories, table shape, related files); directory operations | Files, Tree |
| Branches and snapshots | `.../branches`, `/v2/snapshots` | Work apart from main, review the diff, merge; read-only views | Branches, Snapshots |
| Proposals | `.../proposals`, `/v2/proposals` | Changes that wait for a reviewer | Proposals |
| Ingest and uploads | `.../ingest`, `.../uploads`, `/v2/uploads` | Texts, URLs and conversations; files over 16 MiB | Ingest, Uploads |
| Processing | `/v2/versions`, `/v2/jobs`, `.../processing` | Where a version is in parsing, indexing and distillation | Processing, Jobs |
| Retrieval | `/v2/retrieval/search`, `.../context`, `.../answer`, `.../context/{pack_id}/feedback` | Ranked passages, context packs, cited answers; all three take `as_of` to read as of an earlier time | Retrieval |
| Memories | `/v2/memories`, `.../{id}/restore`, `.../{id}/undo`, `.../{id}/provenance`, `/v2/forget-requests` | Remember, list, review, correct, forget and restore; where a memory came from | Memories |
| Entries | `/v2/entries`, `.../{id}/card` | Any stored item by id, including texts and conversations without a path; the file card by id | Entries |
| Knowledge (optional) | `/v2/spaces/{id}/knowledge`, `.../knowledge/items`, `/v2/knowledge/items/{id}` | A map of what a Space holds, knowledge items with their evidence, table aggregates. Served with `MIRABASE_KNOWLEDGE_MAP=on` | Knowledge |
| Principals and keys | `/v2/principals`, `/v2/api-keys`, `/v2/whoami` | People and agents, and their keys | Principals, API keys, Identity |
| Changes and webhooks | `.../changes`, `.../activity`, `.../webhooks`, `/v2/webhooks` | What changed, and signed notifications of it | Changes, Webhooks |
| Exports and imports | `.../exports`, `.../imports` | A Space's files as an archive, and back | Transfers |
| Operations | `/v2/audit/events`, `/v2/request-logs`, `/v2/usage`, `/v2/limits`, `/v2/queue` | Who did what, recent requests, usage against the deployment's limits, the processing queue | Audit, Request logs, Usage |

## Authentication

Send the key as a bearer token: `Authorization: Bearer <key>`. `GET /v2/whoami` shows the principal, capabilities and Spaces of the key. Each operation lists the capability it needs under `x-mirabase-capability`.

## Errors

Errors share one envelope:

```json
{ "error": { "code": "precondition_failed", "status": 412, "message": "...", "retryable": false, "request_id": "req_..." } }
```

`code` is stable and documented per operation; `request_id` identifies the request in the server logs. Some errors add the field at fault, the current version of a file, or a job id.

## Concurrency and retries

- Reads of a file return an `ETag` (the version id in quotes). Send it back as `If-Match` on a write to make the write conditional; a mismatch is `412 precondition_failed`. `If-Match: *` requires the file to exist; `If-None-Match: *` creates only.
- On writes that declare the `Idempotency-Key` header, sending the same `Idempotency-Key` again with the same principal, API key and input replays the original result for 24 hours; the same `Idempotency-Key` with different input gets `409 conflict`. Merging a branch requires an `Idempotency-Key`.
- `search`, `context` and `answer` read the header too, bound to the input: a retry with the same key and input is charged once where requests are metered, and an answer is replayed for 24 hours while everything it cited is still visible. For retrieval, different input is a new request, not a `409`.
- Authenticated `/v2` responses carry `RateLimit-Limit`, `RateLimit-Remaining` and `RateLimit-Reset` (seconds until the bucket is full again); a `429 rate_limited` names the limit that was hit in `limit` (`request_rate` or `concurrency`); `ingest_backlog` and `quota_exceeded` are separate codes.
- Every response carries `X-Request-Id`.

## Pagination

Lists return `{data, next_cursor}`. Pass `cursor=<next_cursor>` until `next_cursor` is absent. `limit` is the page size: 20 by default, 100 at most. Search is not paginated: its `limit` is the number of results, 20 by default and 50 at most.

## Versions and compatibility

New operations, new optional request fields and new response fields can appear in any release; clients should ignore response fields they do not know. Removing a field, changing its meaning or requiring a new request field is a breaking change and follows [Versioning](versioning.md).
