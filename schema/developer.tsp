import "@typespec/http";
import "@typespec/openapi";
import "./developer/common.tsp";
import "./developer/identity.tsp";
import "./developer/spaces.tsp";
import "./developer/entries.tsp";
import "./developer/branches.tsp";
import "./developer/snapshots.tsp";
import "./developer/webhooks.tsp";
import "./developer/transfers.tsp";
import "./developer/files.tsp";
import "./developer/ingest.tsp";
import "./developer/processing.tsp";
import "./developer/retrieval.tsp";
import "./developer/request-logs.tsp";
import "./developer/billing.tsp";
import "./developer/usage-control.tsp";
import "./developer/memories.tsp";
import "./developer/proposals.tsp";
import "./developer/dreaming.tsp";
import "./developer/memory-graph.tsp";
import "./developer/profile.tsp";
import "./developer/knowledge.tsp";
import "./developer/tasks.tsp";
import "./developer/mcp.tsp";

using TypeSpec.Http;
using TypeSpec.OpenAPI;

// Notes for maintainers, kept out of the published description:
// - This is a separate artifact from the public `/v1` contract and only exists on the `cloud_developer`
//   deployment.
// - Route reconciliation compares `live` operations only and fails if a `planned` operation is registered.
// - The server URL is the host rather than `/v2`, because `/llms.txt` sits outside the version prefix and an
//   OpenAPI document has one base path; `@server` only accepts a namespace here.

/**
 * Mirabase Developer API: one data model, Entry + immutable Version, reached by path, by id, or
 * by meaning.
 *
 * The document served at `/v2/openapi.yaml` lists the operations a developer can call with an API key, all of
 * them live. Each operation carries `x-mirabase-stage: live`. Operations that are planned but not served, the
 * console's own sign-in and team operations, and the operator's operations are left out of it.
 *
 * Start with three calls: `PUT /v2/spaces/default/files?path=/notes/plan.md` stores a file,
 * `POST /v2/memories` stores one lasting statement (or `POST /v2/spaces/default/ingest` with
 * `kind: "conversation"` lets the service distill memories from a conversation), and
 * `POST /v2/retrieval/answer` answers a question from what is stored, with citations. `/llms.txt` walks through
 * them. The main request and response models carry an example.
 *
 * Request bodies are closed: a field this document does not list is refused with 422 `validation_error`, with
 * `field` naming it, instead of being ignored. So is an unknown query parameter. Responses are open: new fields
 * can be added, so ignore the ones you do not know. In a response, a field that does not apply is left out; it is
 * not sent as `null`. In a request, `null` is accepted only where a field's description says it clears a value.
 *
 * Each live operation also carries `x-mirabase-capability`: the capability the key must hold. Two names
 * separated by a space mean the operation needs both, `none` means it checks no capability, and `varies`
 * means the capability depends on the request, as the description says. A Space role or the `tenant_admin`
 * role can be required on top; the description says so.
 *
 * Every authenticated `/v2` response carries `RateLimit-Limit`, `RateLimit-Remaining` and
 * `RateLimit-Reset`, errors included; operations declare them on the success response and the 429
 * to keep this document short. A 429 says which limit was hit in `error.code`. Every response, errors
 * included, also carries `X-Request-Id`: the id the request sent, or one the service issued. It is
 * declared in the same places.
 *
 * `Idempotency-Key` is accepted where an operation declares the header; an operation that does not
 * declare it ignores it. Writes fall into three groups, and the billable reads have a rule of their own (below).
 *
 * - Needs a key to be retried safely: the writes that declare the header. Most of them create or start
 *   something, and without a key a repeat can do it again. The same key, principal, API key and input
 *   replay the original result for 24 hours; the same key with different input gets 409 `conflict`.
 *   Merging a branch requires the key.
 * - Same result when sent again, with no key: replacing an Entry's title or metadata, a version message,
 *   a memory's `pinned` or `valid_to`, a review decision, an upload's parts, completion and abort, a
 *   branch object addressed by its hash, context feedback, revoking a key, and abandoning a branch.
 * - Second call returns 404, because the first one removed what it names: `DELETE` on a file, an Entry,
 *   a memory, a Space member, a snapshot, and a webhook, and undoing a memory written as an Entry. On a
 *   retry of these, 404 means the first call went through. `DELETE` on a Space takes a key: with it a
 *   repeat returns the first answer, without it 404.
 *
 * Search, context and answer change nothing you stored, and declare `Idempotency-Key` for retries. The same key,
 * API key (or principal), operation and body within 24 hours: search and context run again and are charged once;
 * answer replays the first answer, streamed or not, without retrieving or calling the model again. An answer is not
 * replayed, and is answered and charged again, once what it cites can no longer be read by the caller or is no longer
 * current, or after the account writes, corrects or forgets a memory, approves or undoes a consolidation, purges an
 * Entry or deletes a Space. The same key with a different body is a new request, charged again, not a 409.
 *
 * Lists return `{data, next_cursor}`; `limit` is the page size, 20 by default and 100 at most, and
 * each list states its order. The change feed (`GET /v2/spaces/{space_id}/changes`) is the one
 * exception: it returns `{data, cursor, has_more}` and reads 100 events a page by default. A response
 * with `data` and no `next_cursor` in its schema is not a page: search hits, batch results, upload
 * parts, limits, and the activity summary come back whole.
 *
 * A `DELETE` answers 204 when nothing is left to describe (a Space
 * member, a snapshot, a webhook) and 200 with the resource or a receipt when something remains (a
 * revoked key, an abandoned branch, an Entry in the trash, a forgotten memory).
 *
 * A write that is accepted for processing answers with ids to follow. Processing of an Entry is read
 * at `GET /v2/entries/{id}/processing`, or waited for with `Prefer: wait`. `GET /v2/jobs/{id}` for a
 * processing job reports the same chain: it is `succeeded` only once the version is indexed.
 *
 * Operations that carry `x-mirabase-feature` belong to an optional feature of the deployment, such as
 * `memory-dreaming` (offline memory consolidation), `memory-linking` (relations between memories), `memory-profile`
 * (the profile of a Space), `knowledge-map` (the knowledge map, knowledge items and source dossiers) or `experience`
 * (task records): where a deployment does not enable it, those operations do not exist and answer 404, whatever their
 * stage.
 *
 * On a deployment that requires account approval, every API key of an account still waiting answers 403
 * `account_pending_approval` (remediation action `wait_for_approval`), and a rejected account answers 403 `account_rejected`.
 *
 * A failed request returns `{error: DevErrorBody}`. Retry only when `retryable` is true: after `Retry-After` when the
 * response carries it, otherwise with exponential backoff and jitter, and with the same `Idempotency-Key` on a write.
 * `DevErrorBody.code` carries two catalogues: `x-mirabase-remediation-actions` (the next step for each code) and
 * `x-mirabase-error-codes` (each code's status, meaning, and `Retry-After`).
 *
 * Conditional requests: a file read returns `ETag`, the version id in quotes. Send it in `If-Match` on a write or
 * revert to fail with 412 `precondition_failed` when the file changed since; send `If-None-Match: *` to create only.
 * Without either, the last write wins.
 *
 * `Mirabase-Contract-Version` pins the contract a request is served by; omit it for the current compatible contract.
 * A value the service does not support returns 400 `unsupported_contract_version`.
 *
 * Extensions: `x-mirabase-stage` (`live` or `planned`), `x-mirabase-capability`, `x-mirabase-feature`, and
 * `x-mirabase-sse-events` on operations; `x-mirabase-limits` on `DevLimit.name` (every limit with its default, scope,
 * and the error past it); `x-mirabase-mcp-tools` on `POST /mcp` (every MCP tool with its input schema).
 */
@service(#{ title: "Mirabase Developer API" })
@info(#{ version: "0.11.0" })
@server("https://api.mirabase.io", "Developer API")
@useAuth(ApiKeyAuth)
// Decorators apply bottom-up, so the tags are listed in reverse of the order they appear in the document.
@tagMetadata("Billing", #{ description: "Prepaid tokens: the balance, its ledger, buying a pack, the price sheet, the monthly budget, alerts and the usage breakdown. These operations exist only on deployments that sell tokens." })
@tagMetadata("MCP", #{ description: "The same API as Model Context Protocol tools, for Agents." })
@tagMetadata("Memory dreaming", #{ description: "Offline memory consolidation. These operations exist only on deployments that enable it." })
@tagMetadata("Knowledge", #{ description: "What a Space's documents say, read as a map, items with their evidence, table aggregates and source dossiers. These operations exist only on deployments that enable the knowledge layer." })
@tagMetadata("Tasks", #{ description: "Task records: how an agent got a task done, derived from a structured trace and kept as a versioned file. These operations exist only on deployments that enable them." })
@tagMetadata("Memories", #{ description: "The governed list of memories: write, review, correct, forget, and trace them to their sources." })
@tagMetadata("Retrieval", #{ description: "Search, context packs, and cited answers over what the key can read." })
@tagMetadata("Ingest", #{ description: "Add a source that has no path: a URL, text, or a conversation." })
@tagMetadata("Transfers", #{ description: "Export a Space's files as an archive, and import an archive into a Space." })
@tagMetadata("Proposals", #{ description: "Changes an Agent proposes to files it does not own, and their review." })
@tagMetadata("Changes", #{ description: "The ordered change feed of a Space, and a summary of recent activity." })
@tagMetadata("Uploads", #{ description: "Multipart uploads for files over 16 MiB." })
@tagMetadata("Tree", #{ description: "The directory tree of a Space: list it, and make, move, copy, delete, and restore paths." })
@tagMetadata("Files", #{ description: "Files reached by path: read, write, edit, delete, and their history." })
@tagMetadata("Webhooks", #{ description: "Subscriptions that deliver a Space's change feed to a URL you run." })
@tagMetadata("Snapshots", #{ description: "Read-only, point-in-time views of a whole Space." })
@tagMetadata("Branches", #{ description: "Copy-on-write branches of a Space, with checkpoints, diff, and merge." })
@tagMetadata("Jobs", #{ description: "Work that outlives a request: read its status and result." })
@tagMetadata("Entries", #{ description: "Entries reached by id: content, versions, processing, the trash, and erasure." })
@tagMetadata("Spaces", #{ description: "Spaces, which keep one end user's or project's data apart, and their members." })
@tagMetadata("Request logs", #{ description: "The account's recent API requests and the traces of retrieval calls." })
@tagMetadata("Audit", #{ description: "The record of governance and access events." })
@tagMetadata("Usage", #{ description: "Metered usage per Space and the limits this deployment enforces." })
@tagMetadata("API keys", #{ description: "Issue, list, revoke, and rotate the keys that authenticate requests." })
@tagMetadata("Principals", #{ description: "The people and Agents of an account, and the capabilities each can hold." })
@tagMetadata("Identity", #{ description: "Who the calling key is and what it can do." })
@tagMetadata("Operator", #{ description: "For whoever runs the deployment. These operations only accept the root key of its bootstrap tenant." })
@tagMetadata("Console", #{ description: "Sign-in for the developer console. These operations use a session cookie and are not part of the SDK." })
@tagMetadata("Discovery", #{ description: "The two documents that describe this API, served without credentials." })
namespace MirabaseDev;

// Defined here rather than in `common/auth.tsp`: that file is imported by the legacy, public and
// full artifacts, and a new model there would break the frozen legacy hash.

/**
 * `Authorization: Bearer mb_live_…`. An opaque credential the service looks up on every request,
 * not a JWT, so nothing can be read from it.
 */
@extension("x-bearer-format", "opaque")
model ApiKeyAuth {
  type: AuthType.http;
  scheme: "bearer";
}

@tag("Discovery")
interface Discovery {
  @get
  @route("/llms.txt")
  @useAuth(NoAuth)
  @extension("x-mirabase-stage", "live")
  @extension("x-mirabase-capability", "none")
  @doc("Machine-readable guide to this API, served without credentials.")
  @summary("Read llms.txt")
  llms(): {
    @statusCode _: 200;
    @header contentType: "text/plain";

    /** The id of this request: the `X-Request-Id` the request sent, or one the service issued. */
    @header("X-Request-Id") responseRequestId: string;

    @body body: string;
  };

  @get
  @route("/v2/openapi.yaml")
  @useAuth(NoAuth)
  @extension("x-mirabase-stage", "live")
  @extension("x-mirabase-capability", "none")
  @doc("This OpenAPI document, served without credentials.")
  @summary("Read the OpenAPI document")
  openapi():
    | {
      @statusCode _: 200;
      @header contentType: "application/yaml";

      /** The id of this request: the `X-Request-Id` the request sent, or one the service issued. */
      @header("X-Request-Id") responseRequestId: string;

      @body body: string;
    }
    | { @statusCode _: 503; @body body: DevErrorResponse; };
}
