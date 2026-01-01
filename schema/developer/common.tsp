import "@typespec/http";
import "@typespec/openapi";

using TypeSpec.Http;
using TypeSpec.OpenAPI;

namespace MirabaseDev {
  /** Opaque server-issued identifier. Clients compare it byte for byte. */
  @minLength(1)
  @maxLength(256)
  scalar DevId extends string;

  /**
   * A Space id; `default` for your default Space (your own, or the only Space you can see); or `ext:<external_id>` for
   * the Space that carries your own id for it, such as `ext:user-42`. All three work in a path, in `?space_id=`, and in
   * `space_ids`. An `external_id` that no visible Space carries returns 404.
   */
  @minLength(1)
  @maxLength(256)
  scalar DevSpaceRef extends string;

  /** Opaque pagination or change cursor. */
  @minLength(1)
  @maxLength(1024)
  scalar DevCursor extends string;

  /**
   * Absolute path inside a Space: `/` then names joined by single `/`, no trailing `/`. At most 64 levels, 4096 bytes,
   * 255 bytes per name. Names compare by NFKC and case folding and keep the spelling you wrote. `.`, `..`, control
   * characters, backslashes, and leading or trailing whitespace are not allowed, and `/.mirabase/` is reserved except
   * for `/.mirabase/skills/<name>/...`. A path over these limits returns 422 `path_too_long`.
   */
  @minLength(1)
  @maxLength(4096)
  @pattern("^/")
  scalar DevPath extends string;

  @minLength(1)
  @maxLength(512)
  @pattern("^\\s*[!-~]+\\s*$")
  scalar DevIdempotencyKey extends string;

  /** One metadata value: not empty, at most 256 bytes of UTF-8. */
  @minLength(1)
  @maxLength(256)
  scalar DevMetadataValue extends string;

  /**
   * Your own keys and values on an Entry; their meaning belongs to the caller. A key is 1 to 64 of `a-z`, `0-9`, `_`,
   * `.`, `-`; a value is a string or a list of strings, at most 32 values in all. Retrieval can filter on them by exact
   * match (`filter.metadata`). A list of one value is the same thing as that value: `["a"]` is stored and read back as
   * `"a"`.
   *
   * Keys starting with `mirabase.` are written by the service and rejected in requests. Identity field names
   * (`user_id`, `tenant_id`, `principal_id`, `roles`, `capabilities`, `entitlements`, in either case style) return 403
   * `identity_override` anywhere in a body, here included.
   *
   * To keep one end user's data apart, give that user a Space. Metadata narrows search, but memory is kept per Space:
   * forgetting a sentence, the history of a changing fact, and `memory_view` do not look at metadata, so two end users
   * sharing a Space also share its memory.
   */
  model DevMetadata is Record<DevMetadataValue | DevMetadataValue[]>;

  /**
   * What a key may do. A request acts with the capabilities its key and its principal both hold
   * (`effective_capabilities` on `GET /v2/whoami`). Each live operation names the one it needs in
   * `x-mirabase-capability`.
   *
   * - `knowledge:read`: read Spaces, files, Entries, memories, and the change feed, and call search and context.
   * - `knowledge:answer`: call `POST /v2/retrieval/answer`, together with `knowledge:read`.
   * - `knowledge:write`: write, edit, trash, and restore files and Entries; ingest and upload; work on branches and
   *   snapshots; decide proposals; write an Agent's own memory; close or forget a distilled memory.
   * - `knowledge:manage`: create, change, and delete Spaces and their members, erase Entries for good, and manage
   *   webhooks.
   * - `memory:confirm`: write, review, correct, and undo confirmed memories. A conversation ingested with it distills
   *   confirmed memories instead of candidates.
   * - `memory:candidate`: can be granted, but no `/v2` operation requires it.
   */
  union DevCapability {
    "knowledge:read",
    "knowledge:answer",
    "knowledge:write",
    "knowledge:manage",
    "memory:candidate",
    "memory:confirm",
  }

  /**
   * A principal's role in one Space. An operation needs both a capability and a minimum role. `viewer`: read files,
   * Entries, the tree, and memories; search, build context, answer, and export. `editor`: what a viewer can, plus
   * write, edit, move, trash, restore, revert, ingest, import, take snapshots, work on branches, and review file
   * proposals (an Agent also needs `write_mode: direct`). `owner`: what an editor can, plus manage members and
   * webhooks, change version messages, erase Entries, and delete the Space. An operation's description states any
   * stricter rule.
   */
  union DevSpaceRole {
    "owner",
    "editor",
    "viewer",
  }

  model DevRequestHeaders {
    /** Caller correlation id. The service replaces an invalid value with one it issues. */
    @header("X-Request-Id")
    requestId?: string;

    /** Explicit contract version to negotiate. Omit to use the current compatible contract. */
    @header("Mirabase-Contract-Version")
    contractVersion?: string;
  }

  model DevWriteHeaders {
    ...DevRequestHeaders;

    /**
     * The same `Idempotency-Key`, principal, API key, operation, and input replay the original result for 24 hours. The
     * same `Idempotency-Key` with different input returns 409 `conflict`.
     */
    @header("Idempotency-Key")
    idempotencyKey?: DevIdempotencyKey;
  }

  model DevPreferWaitHeader {
    /**
     * `wait=N`, at most 10: hold the response for up to N seconds until this version finishes processing. The write is
     * already committed, so timing out only means `knowledge.state` has not reached `indexed` yet. Where the deployment
     * enables processing events, `wait=N; for=processed` waits until `status.state` is terminal, after relations, a
     * summary and memory distillation; elsewhere `for` is ignored. Those steps start after a short
     * delay and usually end a minute or more after the write, so a 10-second wait often returns before `processed`:
     * then poll `status.status_url` with backoff (the SDKs' `processing.wait` does). On a conversation `ingest`,
     * `wait=N; for=memories` (N at most 30) waits for the batch to be distilled and returns `memory_changes`. On `files` writes,
     * `handling=proposal` turns a write that would be 403 `proposal_required` into a proposal (202
     * `DevProposalReceipt`); anywhere else it changes nothing. Other preferences are ignored.
     */
    @header("Prefer") prefer?: string;
  }

  model DevPreferProposalHeader {
    /**
     * `handling=proposal`: a write that would be 403 `proposal_required`, an Agent in `proposal` mode
     * changing a file it does not own, becomes a proposal instead. Anywhere else it changes nothing.
     * Where the deployment enables processing events, `wait=N` (at most 10, optionally `; for=processed`) also holds
     * the response until the written versions are searchable or processed; a malformed `wait` is ignored here.
     * Other preferences are ignored.
     */
    @header("Prefer") prefer?: string;
  }

  model DevPreferAsyncHeader {
    /**
     * `respond-async`: a request of exactly one operation that would return 409 `subtree_too_large` runs as a job
     * instead and returns 202 `DevJobReceipt`. Under the limit the request runs as usual, with no `Preference-Applied`;
     * several operations over the limit return 422 `validation_error` with `field: "Prefer"`. Other preferences are
     * ignored.
     */
    @header("Prefer") prefer?: string;
  }

  model DevPreferMergeHeader {
    /**
     * `handling=proposal`: an Agent in `proposal` mode changing a file it does not own proposes the change
     * instead (`proposed_items`). `respond-async`: a merge over 1000 paths runs as a job instead, 202
     * `DevJobReceipt`. The two can be combined. Other preferences are ignored.
     */
    @header("Prefer") prefer?: string;
  }

  /** The answer when a request became a job. */
  model DevJobAcceptedHeaders {
    /** `/v2/jobs/{job_id}`: poll it until `status` is `succeeded` or `failed`. */
    @header("Location") location: string;

    /** `respond-async`. */
    @header("Preference-Applied") preferenceApplied: string;
  }

  model DevPreferenceAppliedHeader {
    /**
     * `wait=N` when the request waited, on operations that take `Prefer: wait`; `wait=N; for=processed` when it waited
     * for processing to end. Absent when it did not, such as when the key already has 4 requests waiting (with
     * processing events enabled, also 64 per account). `handling=proposal` when a write became a proposal.
     */
    @header("Preference-Applied") preferenceApplied?: string;
  }

  model DevFileIfMatchHeader {
    /**
     * One ETag (the version id in quotes): returns 412 unless it matches the latest version. Or `*`: returns 412 unless
     * the file or Entry exists. Omit for last-write-wins.
     */
    @header("If-Match") ifMatch?: string;
  }

  model DevIfMatchRequestHeaders {
    ...DevRequestHeaders;
    ...DevFileIfMatchHeader;
  }

  /**
   * Read as of an earlier moment. `as_of` only selects among what you can read now: an Entry that is in the trash,
   * purged, or outside your Spaces, `read_root` or metadata scope now is not readable at any moment, and a forgotten
   * memory never comes back.
   */
  model DevAsOfQuery {
    /**
     * An RFC 3339 time with an offset, such as `2026-11-20T08:00:00Z`: read what was there at that moment. Not in the
     * future (422 `as_of_out_of_range`). Excludes `version`, `branch` and `snapshot` (422).
     */
    @query as_of?: utcDateTime;
  }

  model DevPageQuery {
    /** The `next_cursor` of the previous page. Omit it to start from the first page. */
    @query cursor?: DevCursor;

    /** How many items a page holds at most: 1 to 100, 20 by default. */
    @minValue(1)
    @maxValue(100)
    @query
    limit?: int32 = 20;
  }

  /** Paginated list. The `next_cursor` key is absent on the last page. */
  model DevPage<T> {
    /** The items on this page. */
    data: T[];
    /** Pass it as `cursor` to get the next page. Absent on the last page. */
    next_cursor?: DevCursor;
  }

  /** What to do about an error. Branch on `action`; the error's `message` may change. */
  model DevRemediation {
    /** Stable action name, such as `check_api_key` after `unauthorized`. */
    action: string;

    /**
     * Where the action is documented: the error code's row in the deployment's error catalogue
     * (`https://mirabase.io/developers/errors#<code>` on Mirabase Cloud), or `/llms.txt` where there is none.
     */
    doc_url?: url;
  }

  /**
   * State of the request-rate bucket this request drew from. Each key has one bucket for `GET`,
   * `HEAD` and `POST /v2/retrieval/search` and `context`, and one for everything else. Absent when
   * the request carried no valid credentials.
   * An account also has a total across all its keys (`GET /v2/limits`); a request refused by the
   * total reports that bucket instead. Enforced per server process, so treat the numbers as a guide,
   * not an exact allowance.
   */
  model DevRateLimitHeaders {
    /**
     * Not a rate-limit header, but returned in the same places and on every other response too. The id of this
     * request: the `X-Request-Id` the request sent, or one the service issued when it sent none or an invalid one. An
     * error body carries the same value as `request_id`. Quote it when you report a problem.
     */
    @header("X-Request-Id") responseRequestId: string;

    /** Requests per minute. Also the bucket capacity, so a short burst can use all of it at once. */
    @header("RateLimit-Limit") rateLimitLimit?: int32;

    /** Requests available right now. */
    @header("RateLimit-Remaining") rateLimitRemaining?: int32;

    /** Seconds until the bucket is full again. */
    @header("RateLimit-Reset") rateLimitReset?: int32;

    /**
     * Prepaid tokens only (deployments that sell them, accounts on them), on successful responses of operations that
     * charge: tokens this request was charged. Final.
     */
    @header("Mirabase-Tokens-Charged") tokensCharged?: int64;

    /** Tokens held for this request's model calls that settle after the response; the ledger has the final amount. */
    @header("Mirabase-Tokens-Reserved") tokensReserved?: int64;

    /** The account's spendable tokens after this request's last charge or hold, when it had one. */
    @header("Mirabase-Tokens-Remaining") tokensRemaining?: int64;
  }

  /** A path main changed after the branch first touched it. Nulls mean no such version: the file did not exist. */
  model DevMergeConflict {
    path: DevPath;
    /** The main version the branch started from at this path. Null when the file did not exist then. */
    base_version_id: DevId | null;
    /** Main's latest version at this path now. Null when the file no longer exists. */
    main_version_id: DevId | null;

    /** The branch's content hash, the same value as its `etag` without quotes. Null on a delete. */
    branch_version_id: string | null;
  }

  /**
   * What a failed request returns under `error`: a stable `code` to branch on, the HTTP `status`, a `message` for
   * people, the `request_id`, whether a retry can help, and, for a code with a fixed next step, a `remediation`.
   */
  model DevErrorBody {
    /**
     * Machine-readable code, such as `path_conflict` or `edit_ambiguous`. On a 429: `rate_limited`
     * for the request rate or too many concurrent operations (`limit` says which), `too_many_waiters` when a key already
     * holds 4 long polls, `ingest_backlog` when too many jobs are queued, `too_many_jobs` when a Space
     * already runs 4 exports or 4 other jobs, `quota_exceeded` when a stored quota is used up.
     *
     * `x-mirabase-remediation-actions` on this field lists every code that has a fixed next step and
     * the `remediation.action` it comes with. Branch on the action, not on the message. A code that is
     * not listed has no fixed next step: go by the HTTP status. Two codes depend on `field`: `conflict`
     * carries `use_new_idempotency_key` only when `field` is `Idempotency-Key`, and `precondition_failed` carries
     * `choose_another_path` instead of `reread_and_retry` when `field` is `If-None-Match` (a create-only write met an
     * existing file). New codes can be added, so treat an unknown one like an unlisted one.
     *
     * `x-mirabase-error-codes` on this field lists every code an API key can receive, with its HTTP status, its
     * meaning, and, where the response carries `Retry-After`, the seconds it gives (`retry_after`).
     */
    @extension("x-mirabase-error-codes", #{
      validation_error: #{
        status: #[400, 422],
        description: "The request is invalid."
      },
      invalid_request: #{
        status: #[400, 422],
        description: "The request is invalid."
      },
      unsupported_contract_version: #{
        status: #[400],
        description: "The service does not support this `Mirabase-Contract-Version` value: drop the header."
      },
      unauthorized: #{
        status: #[401],
        description: "The key is missing, invalid, expired, or revoked."
      },
      account_pending_approval: #{
        status: #[403],
        description: "The account has not been approved yet. Retry after approval, with the same key."
      },
      account_rejected: #{
        status: #[403],
        description: "The account was not approved. Reach out through the contact page."
      },
      account_suspended: #{
        status: #[403],
        description: "The account is suspended. Reach out through the contact page."
      },
      forbidden: #{
        status: #[403],
        description: "Capability or role is insufficient."
      },
      identity_override: #{
        status: #[403],
        description: "The request sent a server-controlled field such as `principal_id`."
      },
      proposal_required: #{
        status: #[403],
        description: "An Agent changed someone else's file and needs `write_mode: direct`."
      },
      reserved_path: #{
        status: #[403],
        description: "The path is under `/.mirabase/`."
      },
      outside_write_root: #{
        status: #[403],
        description: "The write lands outside the member's write root."
      },
      outside_read_root: #{
        status: #[403],
        description: "A member with a read root used a branch."
      },
      outside_metadata_scope: #{
        status: #[403],
        description: "A key with a metadata scope wrote another value under a scope key: leave the key out, or send the scope's first value."
      },
      scoped_key_route_unavailable: #{
        status: #[403],
        description: "A key with a metadata scope can only read, search, answer, and ingest: this operation needs a key without a scope."
      },
      insufficient_scope: #{
        status: #[403],
        description: "An MCP connection signed in with OAuth lacks the scope this tool needs, or the connection is read only: the error lists the scopes to request again. Never returned to an API key."
      },
      token_audience_mismatch: #{
        status: #[401],
        description: "An MCP access token (`mbat_`) was sent to the REST API: it is valid only at the MCP address it was issued for. Use an API key."
      },
      managed_key: #{
        status: #[409],
        description: "The key belongs to an MCP connection: it cannot be rotated or issue keys. Revoke or limit it, or the connection, in the console."
      },
      balance_insufficient: #{
        status: #[402],
        description: "With prepaid tokens on: the account's token balance cannot cover this write, model call, or answer. Add tokens in the console; reads of existing data keep working."
      },
      key_token_limit_reached: #{
        status: #[402],
        description: "With prepaid tokens on: the API key reached its token limit. The team's owner or an admin raises it in the console, or wait for its period to end; reads keep working."
      },
      budget_exceeded: #{
        status: #[402],
        description: "With prepaid tokens on: the account reached its monthly token budget. The team's owner or an admin raises it in the console, or wait for the next month (UTC); reads keep working."
      },
      key_token_limited: #{
        status: #[403],
        description: "With prepaid tokens on: an API key with a token limit cannot issue or rotate API keys. Use the console or a key without a token limit."
      },
      console_session_required: #{
        status: #[403],
        description: "This operation accepts a console session only, not an API key: do it in the console."
      },
      not_found: #{
        status: #[404],
        description: "Missing or not visible to you."
      },
      content_not_ready: #{
        status: #[404],
        description: "This view waits for processing."
      },
      branch_not_found: #{
        status: #[404],
        description: "The branch does not exist."
      },
      checkpoint_not_found: #{
        status: #[404],
        description: "The checkpoint does not exist."
      },
      object_not_found: #{
        status: #[404],
        description: "The branch object does not exist."
      },
      snapshot_not_found: #{
        status: #[404],
        description: "The snapshot does not exist."
      },
      as_of_unresolved: #{
        status: #[409],
        description: "A file that existed at the `as_of` moment was moved or renamed since and its earlier path is no longer on record, so what was at this path then cannot be told. Read the entry by id with `as_of`."
      },
      as_of_out_of_range: #{
        status: #[422],
        description: "`as_of` is in the future, or earlier than the history on record for this read (paths, trash state and memories: 90 days; versions of an entry read by id: no limit)."
      },
      as_of_history_too_large: #{
        status: #[422],
        description: "The Space has too much recent history to rebuild its tree at a moment. Read entries by id with `as_of`, or use a snapshot."
      },
      webhook_not_found: #{
        status: #[404],
        description: "The webhook does not exist."
      },
      upload_not_found: #{
        status: #[404],
        description: "The upload does not exist."
      },
      method_not_allowed: #{
        status: #[405],
        description: "The path exists, but not for this method. `Allow` lists the methods it takes."
      },
      virtual_file: #{
        status: #[405],
        description: "`/.mirabase/memory/MEMORY.md` and `RECENT.md` are read-only views."
      },
      request_timeout: #{
        status: #[408],
        description: "Reading the request body timed out."
      },
      conflict: #{
        status: #[409],
        description: "The request conflicts with the current state. `remediation.action` is `use_new_idempotency_key` only when an `Idempotency-Key` was reused with different input; other conflicts have no action."
      },
      path_conflict: #{
        status: #[409],
        description: "The target path is occupied."
      },
      not_a_directory: #{
        status: #[409],
        description: "A segment of the path is a file."
      },
      move_into_descendant: #{
        status: #[409],
        description: "A directory cannot move into itself."
      },
      copy_into_descendant: #{
        status: #[409],
        description: "A directory cannot be copied into itself."
      },
      directory_not_empty: #{
        status: #[409],
        description: "Deleting a non-empty directory needs `recursive: true`."
      },
      subtree_too_large: #{
        status: #[409],
        description: "Over the synchronous node limit: split the request, or send `Prefer: respond-async`."
      },
      directory_is_write_root: #{
        status: #[409],
        description: "The directory is, or contains, a member's write root."
      },
      directory_is_read_root: #{
        status: #[409],
        description: "The directory is, or contains, a member's read root."
      },
      content_url_unavailable: #{
        status: #[409],
        description: "A small text file kept on the server has no URL: read it with `view=raw`."
      },
      too_many_open_proposals: #{
        status: #[409],
        description: "The Agent already has 100 open proposals in the Space."
      },
      proposal_conflict: #{
        status: #[409],
        description: "The file changed or went to the trash since the proposal: submit a new one."
      },
      proposal_closed: #{
        status: #[409],
        description: "The proposal or memory proposal is no longer open."
      },
      memory_pending_review: #{
        status: #[409],
        description: "The memory is waiting for review: review it before changing it."
      },
      memory_already_reviewed: #{
        status: #[409],
        description: "The memory is no longer pending review."
      },
      memory_superseded: #{
        status: #[409],
        description: "The memory was replaced by a later revision: read the current one."
      },
      undo_window_expired: #{
        status: #[409],
        description: "Undo is available for 30 minutes only."
      },
      undo_not_applicable: #{
        status: #[409],
        description: "A distilled fact has no write to undo: undo the correction that replaced it."
      },
      memory_not_restorable: #{
        status: #[409],
        description: "The forgotten memory can no longer be restored: its source was distilled again without it."
      },
      memory_held_by_forget_request: #{
        status: #[409],
        description: "A request to forget made in a conversation also covers the memory: undo that request first, then restore."
      },
      memory_forgotten: #{
        status: #[409],
        description: "The memory was forgotten: restore it with `POST /v2/memories/{memory_id}/restore`, not through the trash."
      },
      upload_not_open: #{
        status: #[409],
        description: "The upload is completed or aborted: start a new one."
      },
      upload_conflict: #{
        status: #[409],
        description: "The upload is in a conflicting state: start a new one."
      },
      snapshot_name_taken: #{
        status: #[409],
        description: "The Space already has a snapshot with this name."
      },
      too_many_snapshots: #{
        status: #[409],
        description: "The Space has its maximum of snapshots."
      },
      snapshot_too_large: #{
        status: #[409],
        description: "Over the snapshot's file limit."
      },
      too_many_webhooks: #{
        status: #[409],
        description: "The Space has its maximum of webhooks."
      },
      export_too_large: #{
        status: #[409],
        description: "The export is over the file or byte limit: export a `path` at a time."
      },
      artifact_not_ready: #{
        status: #[409],
        description: "The export has not finished."
      },
      space_busy: #{
        status: #[409],
        description: "The Space stayed busy for 2 seconds.",
        retry_after: "1"
      },
      space_external_id_taken: #{
        status: #[409],
        description: "Another Space in the account already has this `external_id`. If you can see it, get it with `GET /v2/spaces?external_id=` or `PUT /v2/spaces/ext:<external_id>`; if you cannot, choose another id."
      },
      job_in_flight: #{
        status: #[409],
        description: "Work is in flight: wait for `job_id`."
      },
      evidence_changed: #{
        status: #[409],
        description: "The evidence changed while the result was built: send it again."
      },
      branch_not_active: #{
        status: #[409],
        description: "The branch is merged or abandoned."
      },
      branch_name_taken: #{
        status: #[409],
        description: "An active branch already has this name."
      },
      branch_limit_reached: #{
        status: #[409],
        description: "The Space has its maximum of active branches."
      },
      branch_too_large: #{
        status: #[409],
        description: "The branch has its maximum of paths."
      },
      checkpoint_limit_reached: #{
        status: #[409],
        description: "The branch has its maximum of checkpoints."
      },
      merge_conflict: #{
        status: #[409],
        description: "Main changed paths the branch also changed: see `conflicts`."
      },
      merge_too_large: #{
        status: #[409],
        description: "Over 1000 paths in one merge: split it with `paths`, or send `Prefer: respond-async`."
      },
      merge_in_progress: #{
        status: #[409],
        description: "A merge job of this branch is queued or running."
      },
      dream_run_in_flight: #{
        status: #[409],
        description: "A dream of this scope is queued or running."
      },
      dreaming_disabled: #{
        status: #[409],
        description: "The Space's consolidation setting is `off`."
      },
      api_key_not_live: #{
        status: #[409],
        description: "The key is revoked or expired."
      },
      token_limit_frozen: #{
        status: #[409],
        description: "With prepaid tokens on: the key is revoked, expired or rotated away, and its token limit stays as it is. Change the limit on the live key that replaced it."
      },
      self_rotation_not_allowed: #{
        status: #[409],
        description: "A key cannot rotate itself."
      },
      owner_membership_immutable: #{
        status: #[409],
        description: "The owner's membership cannot change."
      },
      default_space_protected: #{
        status: #[409],
        description: "The default Space cannot be deleted."
      },
      tenant_deleted: #{
        status: #[409],
        description: "The account was deleted."
      },
      tenant_limit_reached: #{
        status: #[409],
        description: "The account has its maximum of live keys, principals, or Spaces."
      },
      gone: #{
        status: #[410],
        description: "The Entry behind this receipt was erased."
      },
      cursor_expired: #{
        status: #[410],
        description: "The cursor is over 90 days old: resync from `tree`."
      },
      artifact_expired: #{
        status: #[410],
        description: "The export failed, is over 7 days old, or was invalidated by a purge or a read-root change."
      },
      export_invalidated: #{
        status: #[410],
        description: "Content was erased or the read scope changed during the export: start a new one."
      },
      precondition_failed: #{
        status: #[412],
        description: "`If-Match` or `If-None-Match` failed. With `field: \"If-None-Match\"` a file already exists at the path: choose another path, or send `If-Match` with its version to replace it."
      },
      payload_too_large: #{
        status: #[413],
        description: "The request body is too large. A file write whose `Content-Length` is over 16 MiB is refused before the body is read; a `text/plain` or `text/markdown` file over 2,000,000 characters, the processing limit of one document, is refused at write time."
      },
      patch_base_too_large: #{
        status: #[413],
        description: "The file is over 1 MiB, too large for `PATCH`."
      },
      archive_too_large: #{
        status: #[413],
        description: "The import archive is too large or has over 10,000 members."
      },
      upload_invalid: #{
        status: #[413, 422],
        description: "The upload request is invalid, or the file is over the limit."
      },
      upload_media_type_mismatch: #{
        status: #[415],
        description: "The uploaded content type differs from the one declared at the start."
      },
      unsupported_media_type: #{
        status: #[415],
        description: "Not UTF-8 text."
      },
      range_not_satisfiable: #{
        status: #[416],
        description: "The `Range` lies outside the file."
      },
      invalid_path: #{
        status: #[422],
        description: "The path breaks the rules."
      },
      path_too_long: #{
        status: #[422],
        description: "The path is over the limit."
      },
      edit_no_match: #{
        status: #[422],
        description: "`old_text` was not found."
      },
      edit_ambiguous: #{
        status: #[422],
        description: "`old_text` appears more than once."
      },
      view_not_available: #{
        status: #[422],
        description: "This source has no such view."
      },
      upload_expired: #{
        status: #[422],
        description: "The upload session has ended."
      },
      upload_size_mismatch: #{
        status: #[422],
        description: "The uploaded bytes differ from the `size` declared at the start."
      },
      upload_integrity_mismatch: #{
        status: #[422],
        description: "The uploaded content does not match `checksum_sha256`: upload again."
      },
      checksum_mismatch: #{
        status: #[422],
        description: "A branch object does not hash to its `sha256`."
      },
      unknown_citation: #{
        status: #[422],
        description: "A citation in the feedback is not in the pack."
      },
      write_root_outside_read_root: #{
        status: #[422],
        description: "The write root is not inside the read root."
      },
      invalid_webhook_url: #{
        status: #[422],
        description: "The webhook URL is not public `https` on port 443."
      },
      unsupported_archive: #{
        status: #[422],
        description: "The import is not a tar or gzip-compressed tar."
      },
      rate_limited: #{
        status: #[429],
        description: "Request rate, concurrency or hourly task record limit reached.",
        retry_after: "Seconds until the request bucket has room when `limit` is `request_rate`; 1 when `limit` is `concurrency`; seconds until the next task record is allowed when `limit` is `task_records`."
      },
      too_many_waiters: #{
        status: #[429],
        description: "A key already holds 4 long polls.",
        retry_after: "1"
      },
      ingest_backlog: #{
        status: #[429],
        description: "Too many jobs are queued for the account: jobs that make content searchable past `tenant_queued_jobs`, or summaries, relations and memories past five times that. `queue` says how many of that kind, the limit, whether processing is paused, and an estimate of how long the queue needs. A key limited to some Spaces or to metadata is told only that the limit is reached.",
        retry_after: "30 to 600: the estimated time until the account's queue is below its limit; 600 while processing is paused. 60 for a key limited to some Spaces or to metadata."
      },
      too_many_jobs: #{
        status: #[429],
        description: "The Space already runs 4 jobs that change the tree, or 4 exports.",
        retry_after: "30"
      },
      login_code_throttled: #{
        status: #[429],
        description: "Console email codes: requested too often, or too many wrong codes from one address.",
        retry_after: "60 when codes are requested too often; 3600 after too many requests or wrong codes in an hour."
      },
      quota_exceeded: #{
        status: #[429],
        description: "A stored quota is used up, or the call would take more of it than is left, and retrying does not help. `quota` names it: `writes`, `storage_bytes`, `model_tokens`, or `model_spend_micro_usd`."
      },
      internal_error: #{
        status: #[500],
        description: "An internal error."
      },
      model_failed: #{
        status: #[502],
        description: "The model call failed while answering."
      },
      original_unavailable: #{
        status: #[503],
        description: "The original is temporarily unavailable."
      },
      answer_unavailable: #{
        status: #[503],
        description: "The answer model is temporarily unavailable."
      },
      object_store_unavailable: #{
        status: #[503],
        description: "Object storage is temporarily unavailable."
      },
      object_store_request_failed: #{
        status: #[503],
        description: "Object storage is temporarily unavailable."
      },
      object_stream_integrity_mismatch: #{
        status: #[503],
        description: "Object storage is temporarily unavailable."
      },
      spec_unavailable: #{
        status: #[503],
        description: "This deployment does not have the feature enabled, and retrying does not help."
      },
      webhooks_unavailable: #{
        status: #[503],
        description: "This deployment does not have the feature enabled, and retrying does not help."
      },
      answer_not_configured: #{
        status: #[503],
        description: "This deployment has no answer model: build a context pack with `POST /v2/retrieval/context` and run your own model."
      },
      table_not_computable: #{
        status: #[422],
        description: "The table or the aggregate request cannot be computed exactly; the message gives the reason. Read the table's rows instead."
      },
      deadline_exceeded: #{
        status: #[504],
        description: "Retrieval ran past the `deadline_ms` in the request."
      }
    })
    @extension(
      "x-mirabase-remediation-actions",
      #{
        account_pending_approval: "wait_for_approval",
        account_rejected: "contact_support",
        account_suspended: "contact_support",
        answer_unavailable: "retry_later",
        answer_not_configured: "use_context_with_your_model",
        as_of_history_too_large: "read_by_entry_id",
        as_of_out_of_range: "choose_time_within_history",
        as_of_unresolved: "read_by_entry_id",
        api_key_not_live: "issue_new_key",
        api_key_required: "use_api_key",
        archive_too_large: "split_archive",
        artifact_expired: "start_new_export",
        artifact_not_ready: "wait_for_job",
        balance_insufficient: "top_up_balance",
        billing_not_applicable: "stop_retrying",
        budget_exceeded: "raise_budget",
        branch_limit_reached: "abandon_or_merge_branches",
        branch_name_taken: "choose_another_name",
        branch_not_active: "open_new_branch",
        branch_not_found: "check_identifier",
        branch_too_large: "merge_or_split_branch",
        checkpoint_limit_reached: "open_new_branch",
        checkpoint_not_found: "check_identifier",
        checksum_mismatch: "fix_request",
        content_not_ready: "wait_and_retry",
        content_url_unavailable: "use_content_endpoint",
        copy_into_descendant: "choose_another_path",
        cursor_expired: "resync_from_tree",
        default_space_protected: "keep_default_space",
        directory_is_read_root: "change_member_read_root",
        directory_is_write_root: "change_member_write_root",
        directory_not_empty: "set_recursive",
        dream_run_in_flight: "wait_for_job",
        dreaming_disabled: "enable_memory_dreaming",
        edit_ambiguous: "add_context_or_replace_all",
        edit_no_match: "reread_and_retry",
        email_already_registered: "restart_login",
        email_domain_not_allowed: "restart_login",
        email_unavailable: "retry_later",
        evidence_changed: "retry_request",
        memory_pending_review: "review_memory_first",
        memory_already_reviewed: "stop_retrying",
        memory_superseded: "read_current_memory",
        undo_window_expired: "stop_retrying",
        undo_not_applicable: "undo_the_correction",
        memory_not_restorable: "stop_retrying",
        memory_held_by_forget_request: "undo_forget_request",
        memory_forgotten: "restore_memory",
        export_invalidated: "start_new_export",
        export_too_large: "split_request",
        forbidden: "check_permissions",
        github_auth_failed: "restart_login",
        github_unavailable: "retry_later",
        gone: "stop_retrying",
        identity_override: "remove_identity_fields",
        ingest_backlog: "wait_and_retry",
        internal_error: "retry_later",
        invalid_code: "request_new_code",
        invalid_path: "fix_path",
        invalid_request: "fix_request",
        invalid_webhook_url: "fix_webhook_url",
        job_in_flight: "wait_and_retry",
        key_token_limit_reached: "raise_key_limit",
        key_token_limited: "use_console",
        token_limit_frozen: "check_identifier",
        login_code_throttled: "wait_and_retry",
        login_throttled: "wait_and_retry",
        merge_conflict: "resolve_conflicts",
        merge_in_progress: "wait_for_job",
        merge_too_large: "split_request",
        method_not_allowed: "fix_request",
        model_failed: "retry_later",
        move_into_descendant: "choose_another_path",
        not_a_directory: "choose_another_path",
        not_found: "check_identifier",
        object_not_found: "check_identifier",
        origin_not_allowed: "use_console",
        original_unavailable: "retry_later",
        outside_metadata_scope: "omit_scope_metadata_keys",
        outside_read_root: "ask_owner_to_change_read_root",
        outside_write_root: "ask_owner_to_change_write_root",
        owner_membership_immutable: "keep_owner_membership",
        patch_base_too_large: "use_put",
        path_conflict: "choose_another_path",
        path_too_long: "shorten_path",
        payment_provider_unavailable: "retry_later",
        payload_too_large: "reduce_payload",
        precondition_failed: "reread_and_retry",
        proposal_closed: "stop_retrying",
        proposal_conflict: "resubmit_proposal",
        proposal_required: "request_direct_write_mode",
        quota_exceeded: "review_usage",
        range_not_satisfiable: "fix_request",
        rate_limited: "wait_and_retry",
        request_timeout: "retry_later",
        deadline_exceeded: "retry_later",
        reserved_path: "choose_another_path",
        scoped_key_route_unavailable: "use_unscoped_key",
        insufficient_scope: "reauthorize_connection",
        token_audience_mismatch: "use_api_key",
        managed_key: "manage_in_console",
        self_rotation_not_allowed: "issue_new_key_then_revoke",
        signature_invalid: "check_webhook_secret",
        signup_capacity_reached: "wait_and_retry",
        signup_closed: "wait_for_signup",
        signup_rate_limited: "wait_and_retry",
        snapshot_name_taken: "choose_another_name",
        snapshot_not_found: "check_identifier",
        snapshot_too_large: "review_usage",
        space_busy: "wait_and_retry",
        space_external_id_taken: "find_space_by_external_id",
        spec_unavailable: "feature_not_enabled",
        subtree_too_large: "split_request",
        tenant_deleted: "stop_requests",
        tenant_limit_reached: "delete_unused_resources",
        terms_required: "accept_terms",
        terms_version_mismatch: "reload_terms",
        too_many_jobs: "wait_and_retry",
        too_many_open_proposals: "review_or_withdraw_proposals",
        too_many_snapshots: "delete_unused_snapshots",
        too_many_waiters: "wait_and_retry",
        too_many_webhooks: "delete_unused_webhooks",
        turnstile_failed: "restart_login",
        unauthorized: "check_api_key",
        unknown_citation: "use_citations_from_pack",
        unsupported_archive: "use_tar_archive",
        unsupported_contract_version: "drop_contract_version",
        unsupported_media_type: "use_put",
        upload_expired: "start_new_upload",
        upload_not_open: "start_new_upload",
        upload_invalid: "fix_request",
        upload_size_mismatch: "fix_request",
        upload_media_type_mismatch: "fix_request",
        upload_not_found: "check_identifier",
        upload_integrity_mismatch: "start_new_upload",
        upload_conflict: "start_new_upload",
        object_store_unavailable: "retry_later",
        object_store_request_failed: "retry_later",
        object_stream_integrity_mismatch: "retry_later",
        validation_error: "fix_request",
        table_not_computable: "read_table_rows",
        view_not_available: "choose_another_view",
        virtual_file: "use_memories_api",
        webhook_not_found: "check_identifier",
        webhooks_unavailable: "feature_not_enabled",
        write_root_outside_read_root: "set_write_root_inside_read_root",
        console_session_required: "use_console",
        invitation_not_found: "request_new_invitation",
        invitation_email_mismatch: "sign_in_with_invited_email",
        invitation_exists: "resend_invitation",
        invitation_rate_limited: "wait_and_retry",
        already_team_member: "stop_retrying",
        already_in_team: "leave_current_team",
        team_limit_reached: "free_team_seats",
        too_many_invitations: "revoke_unused_invitations",
        team_name_required: "name_team_first",
        workspace_not_empty: "empty_workspace_or_use_another_identity",
        billing_settlement_required: "settle_balance_or_wait",
        deletion_worker_unavailable: "retry_later",
        operation_in_progress: "retry_later",
      }
    )
    code: string;

    /**
     * The broad class of the error, decided by the HTTP status, for code that handles a whole class the same way:
     * `invalid_request` (400, 422, and other 4xx not listed here), `authentication` (401), `permission` (403),
     * `not_found` (404, 410), `conflict` (409, 412), `rate_limit` (429), `server` (5xx). Branch on `code` for the
     * specific case. Present on every `/v2` error.
     */
    type?: DevErrorType;

    /** The HTTP status, repeated in the body. */
    status: int32;
    /** English text for people. It may change: branch on `code`. */
    message: string;
    /** Identifies this request in the service's logs. Quote it when you report a problem. */
    request_id: string;

    /** False on `quota_exceeded`: retrying does not help until the quota changes. */
    retryable: boolean;

    /**
     * First offending field on a 422. An unknown field in a request body is reported here by its name; when it looks
     * like a known one (`space_id` where the operation takes `space_ids`), `message` names the field meant.
     */
    field?: string;

    /**
     * Present on 403 `forbidden` when one capability check failed: the capability the credential lacks, such as
     * `knowledge:answer`. `GET /v2/whoami` lists what the key has (`effective_capabilities`).
     */
    required_capability?: string;

    /**
     * On a 422 from request body validation: every problem found, at most 20, so that one round fixes them all.
     * The first one is the problem `field` and `message` describe.
     */
    errors?: DevFieldError[];

    /**
     * Present on 429 `rate_limited`: which limit was hit. `request_rate` is the per-minute request budget that the
     * `RateLimit-*` headers describe. `concurrency` is a limit on work in flight (searches and context calls, answers,
     * or writes to one Space); the request already waited for a free slot, the `RateLimit-*` headers are not sent, and
     * running fewer calls at once helps more than waiting longer. `task_records` is the hourly limit on task records per
     * key (only on deployments with task records enabled); the `RateLimit-*` headers are not sent and `Retry-After` says
     * when the next record is allowed.
     */
    limit?: "request_rate" | "concurrency" | "task_records";

    /**
     * Present on 429 `quota_exceeded`: which quota is used up. `writes`, `model_tokens` and `model_spend_micro_usd` reset
     * at the start of the next month (UTC); `storage_bytes` comes back when files are purged. `GET /v2/usage` shows how
     * much is left.
     */
    quota?: "writes" | "storage_bytes" | "model_tokens" | "model_spend_micro_usd";

    /** Present on 429 `ingest_backlog`: the account's queue. `GET /v2/queue` shows it at any time. */
    queue?: DevBacklog;

    /** Present on 412 `precondition_failed` and 409 `proposal_conflict`: the file's latest version now. */
    current_version_id?: DevId;

    /** Present on 409 `job_in_flight`: the work to wait for. */
    job_id?: DevId;

    /** Present on 409 `merge_conflict`: every path that blocked the merge. */
    conflicts?: DevMergeConflict[];

    remediation?: DevRemediation;
  }

  /** The account's processing queue when it is full. */
  model DevBacklog {
    /** Jobs of the kind that reached its limit queued for the account. For a key limited to some Spaces or to metadata, the limit. */
    queued: int32;

    /**
     * `tenant_queued_jobs` when jobs that make content searchable (parsing, recognition, indexing, publishing) are full;
     * five times it when summaries, relations and memories are.
     */
    limit: int32;

    /** True when the service operator paused processing for the account: waiting does not help until it is resumed. Always false for a key limited to some Spaces or to metadata. */
    paused: boolean;

    /** Estimated seconds until the account's due jobs are done. Absent when it cannot be estimated, and for a key limited to some Spaces or to metadata. */
    eta_seconds?: int32;
  }

  /** The broad class of an error. New values can be added: treat an unknown one like `invalid_request`. */
  union DevErrorType {
    "invalid_request",
    "authentication",
    "permission",
    "not_found",
    "conflict",
    "rate_limit",
    "server",
    string,
  }

  /** One problem in a request body. */
  model DevFieldError {
    /** The field, as a dotted path such as `messages.0.role`. Absent when the problem is the body as a whole. */
    field?: string;

    /** `validation_error`, or a more specific code where one exists. */
    code: string;

    /** English text for people. */
    message: string;
  }

  @example(#{
    error: #{
      code: "validation_error",
      type: "invalid_request",
      status: 422,
      message: "query is required",
      request_id: "req_01JD2M7Q",
      retryable: false,
      field: "query",
      errors: #[
        #{ field: "query", code: "validation_error", message: "query is required" },
        #{ field: "colour", code: "validation_error", message: "unknown field: colour" }
      ],
      remediation: #{ action: "fix_request", doc_url: "https://api.mirabase.io/llms.txt" },
    },
  })
  model DevErrorResponse {
    /** The error. */
    error: DevErrorBody;
  }

  alias DevReadErrors =
    | { @statusCode _: 400; @body body: DevErrorResponse; }
    | { @statusCode _: 401; @body body: DevErrorResponse; }
    | { @statusCode _: 403; @body body: DevErrorResponse; }
    | { @statusCode _: 404; @body body: DevErrorResponse; }
    | { @statusCode _: 422; @body body: DevErrorResponse; }
    | {
      @statusCode _: 429;
      ...DevRateLimitHeaders;

      /**
       * Seconds to wait before retrying: until the request bucket has room for `rate_limited` with `limit: request_rate`,
       * until the next task record is allowed for `limit: task_records`,
       * 1 for `rate_limited` with `limit: concurrency` and for `too_many_waiters`, 30 for `too_many_jobs`, and 30 to 600
       * for `ingest_backlog` (the estimated wait until the account's queue is below its limit). Absent on
       * `quota_exceeded`, which retrying does not fix.
       */
      @header("Retry-After") retryAfter?: int32;

      @body body: DevErrorResponse;
    }
    | { @statusCode _: 500; @body body: DevErrorResponse; }
    | { @statusCode _: 503; @body body: DevErrorResponse; };

  /** `code` is `request_timeout`: the request body did not arrive in time. Nothing was written; send it again. */
  model DevRequestTimeoutError {
    @statusCode _: 408;
    @body body: DevErrorResponse;
  }

  alias DevWriteErrors =
    | DevReadErrors
    | DevRequestTimeoutError
    | {
      @statusCode _: 409;

      /** On `space_busy` only: 1, the seconds to wait before retrying. */
      @header("Retry-After") retryAfter?: int32;

      @body body: DevErrorResponse;
    }
    | { @statusCode _: 410; @body body: DevErrorResponse; }
    | {
      /**
       * On deployments that sell tokens: `balance_insufficient` (the balance cannot pay for this write),
       * `key_token_limit_reached` (the key's token limit) or `budget_exceeded` (the account's monthly budget).
       */
      @statusCode _: 402;
      @body body: DevErrorResponse;
    }
    | { @statusCode _: 412; @body body: DevErrorResponse; }
    | { @statusCode _: 413; @body body: DevErrorResponse; }
    | { @statusCode _: 415; @body body: DevErrorResponse; };

  /**
   * A branch id, or the name of an active branch. An id starts with `brn_`. Prefer the id in anything
   * that retries: a name can move to another branch once the first one closes.
   */
  scalar DevBranchRef extends string;

  /** The branch to act on. Without it the request acts on main. */
  model DevBranchQuery {
    /**
     * The branch to use instead of main: its id, or the name of an active branch. For a member with a `read_root` in
     * this Space, any branch returns 403 `outside_read_root`.
     */
    @query branch?: DevBranchRef;
  }
}
