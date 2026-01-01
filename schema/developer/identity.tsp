import "@typespec/http";
import "@typespec/openapi";
import "./common.tsp";

using TypeSpec.Http;
using TypeSpec.OpenAPI;

namespace MirabaseDev {
  union DevPrincipalKind {
    "human",
    "agent",
  }

  /** There is no display name: the directory stores none. Keep your own label against `id`. */
  model DevPrincipal {
    /** Starts with `prn_` for principals created through the API. */
    id: DevId;

    /** `human` for a person, `agent` for an Agent. */
    kind: DevPrincipalKind;

    /** Directory roles, such as `tenant_admin`. */
    roles: string[];

    /** What keys issued to this principal can be granted at most. */
    capabilities: DevCapability[];

    /** When the principal was created. */
    created_at: utcDateTime;
  }

  model DevCreatePrincipalRequest {
    /** What the principal is: a person or an Agent. */
    kind: DevPrincipalKind;

    /**
     * Capabilities to grant; they must not exceed yours. Omitted means `knowledge:read` for an Agent and none for a
     * human.
     */
    grant_capabilities?: DevCapability[];
  }

  model DevUpdatePrincipalRequest {
    /**
     * Replaces the principal's capabilities. You must hold every capability in this list and every capability the
     * principal has now.
     */
    grant_capabilities: DevCapability[];
  }

  /** A credential, not a principal. It can only narrow what its principal may do. */
  model DevApiKey {
    /** Starts with `key_`. Not the secret: the token is shown once, when the key is created or rotated. */
    id: DevId;

    /** The principal the key acts as. */
    principal_id: DevId;

    /** Your label for the key. */
    name: string;

    /** Non-secret token prefix, for recognizing a key in a list. */
    prefix: string;

    /** What the key may do. Never more than its principal's capabilities. */
    capabilities: DevCapability[];

    /** Absent means not narrowed to specific Spaces. */
    allowed_space_ids?: DevId[];

    /** The metadata scope the key is limited to. Absent means not limited by metadata. */
    metadata_scope?: DevMetadataScope;

    /** After this time the key stops working. Absent when it does not expire. */
    expires_at?: utcDateTime;

    /** When the key was revoked. Absent while it is live. */
    revoked_at?: utcDateTime;

    /** When the key last called the API, to within a minute. Absent until its first call. */
    last_used_at?: utcDateTime;

    /** The principal that issued it. */
    created_by: DevId;

    /** The key that issued or rotated this one. Absent when no key was used. */
    issued_by_key_id?: DevId;

    /** When it was issued. */
    created_at: utcDateTime;

    /** On deployments that sell prepaid tokens: the key's token limit. Absent when it has none. */
    token_limit?: DevKeyTokenLimit;

    /** On deployments that sell prepaid tokens, for accounts on them: tokens charged to the key. */
    token_usage?: DevKeyTokenUsage;
  }

  /** Returned on creation and rotation. The service stores only a hash of `token`. */
  @example(#{
    id: "key_01JD2M8C4W",
    principal_id: "prn_01JD2M7ZT6",
    name: "support-bot",
    prefix: "mb_live_7Qx2",
    capabilities: #["knowledge:read", "knowledge:write"],
    created_by: "prn_01JD2M5H0A",
    created_at: utcDateTime.fromISO("2026-11-17T08:00:00Z"),
    token: "mb_live_7Qx2…",
  })
  model DevIssuedApiKey {
    ...DevApiKey;

    /**
     * The secret, shown this once. Absent on an idempotent replay, because it is not stored:
     * rotate the key if the original response was lost.
     */
    token?: string;
  }

  /**
   * Permission by metadata: the labels a key is limited to. Each key of the object names one or several values. The API
   * key then only sees an Entry that holds, under every one of these keys, at least one of the listed values; an Entry
   * without them does not exist for it, in search, context, answers, reads by id, and memories alike. What the key
   * ingests is stored with the first value of each key, so it can read back what it wrote and cannot write into another
   * scope. `{"customer": ["acme", "shared"]}` reads what is labeled `acme` or `shared` and writes as `acme`.
   */
  model DevMetadataScope is Record<DevMetadataValue | DevMetadataValue[]>;

  /**
   * Uses `actor_id` and `grant_capabilities` instead of `principal_id` and `capabilities`, which are server-controlled:
   * a request that sends them is rejected with `identity_override`. The same applies to `POST` and
   * `PATCH /v2/principals`.
   */
  model DevCreateApiKeyRequest {
    /**
     * The principal the key acts as. A calling key narrower than its own principal (fewer capabilities, a Space list,
     * or a metadata scope) can issue keys only for that principal.
     */
    actor_id: DevId;

    /** A name for the key, 1 to 256 characters, to tell keys apart in listings. */
    @minLength(1)
    @maxLength(256)
    name: string;

    /** Must not exceed the capabilities of the principal or of the caller. */
    @minItems(1)
    grant_capabilities: DevCapability[];

    /**
     * Omit to leave Spaces unrestricted; an empty list is rejected. Each item is a Space id, `default` or
     * `ext:<external_id>`, resolved for the caller as in a path when the key is issued; the key keeps the Space ids.
     */
    @minItems(1)
    @maxItems(100)
    allowed_space_ids?: DevSpaceRef[];

    /**
     * Limit the key to Entries that carry these metadata labels: 1 to 8 keys, each with one value or up to 8 values. It
     * cannot be changed afterward, and rotating the key keeps it. A key with a scope can use `whoami`, `limits`,
     * reading Spaces, `GET /v2/entries` and an Entry's content and processing, `GET /v2/jobs/{id}`, reading memories,
     * `search`, `context`, `answer`, context feedback, `ingest`, and MCP; every other operation returns 403
     * `scoped_key_route_unavailable`. Ingesting with a different value for a metadata key in the scope returns 403
     * `outside_metadata_scope`. For a hard boundary between end users, give each user a Space; use a scope for finer
     * slices inside one.
     */
    metadata_scope?: DevMetadataScope;

    /**
     * Must be in the future. Required when the calling key expires, and must not be later than
     * that key's own expiry.
     */
    expires_at?: utcDateTime;
  }

  model DevWhoamiKey {
    id: DevId;
    /** The first characters of the key: safe to show, enough to tell keys apart. */
    prefix: string;
    /** What the key itself allows. A request acts with `effective_capabilities`, the part the principal also has. */
    capabilities: DevCapability[];

    /** The Spaces the key is narrowed to. Absent means not narrowed to specific Spaces. */
    allowed_space_ids?: DevId[];

    /** The metadata scope the key is limited to. Absent means not limited by metadata. */
    metadata_scope?: DevMetadataScope;

    /** When the key stops working. Absent when it does not expire. */
    expires_at?: utcDateTime;
  }

  model DevWhoami {
    /** The account this key belongs to. */
    tenant_id: DevId;

    /** Who the request acts as. */
    principal: DevPrincipal;

    /** Absent when the request was not authenticated with an API key. */
    key?: DevWhoamiKey;

    /** Principal capabilities intersected with key capabilities. */
    effective_capabilities: DevCapability[];
  }

  /**
   * The account's plan. `standard` uses this deployment's limits. `free` is what a self-serve signup starts on: it
   * also caps storage, monthly writes, monthly model tokens, monthly model spending and the request rate (see
   * `GET /v2/limits`). `legacy` is an account opened before plans existed: it keeps this deployment's limits, like
   * `standard`.
   */
  union DevPlan {
    "free",
    "standard",
    "legacy",
  }

  model DevUsageFigure {
    /**
     * `writes` (per calendar month, UTC), `storage_bytes` (cumulative), `model_tokens` (per calendar month, UTC: input
     * and output tokens of the service's language-model calls for this account: answers, distillation, summaries,
     * memory consolidation and context planning), or `model_spend_micro_usd` (per calendar month, UTC: every billable model call for this
     * account, including speech recognition, OCR, reranking, embeddings and web search, at the service's list prices,
     * in millionths of a US dollar). The two model metrics are only in `tenant_totals`, only on a plan that limits them,
     * and `used` includes calls still in progress.
     */
    metric: "writes" | "storage_bytes" | "model_tokens" | "model_spend_micro_usd";

    /** The start of the window `used` counts from. The Unix epoch for a cumulative metric. */
    window_start: utcDateTime;

    /** How much of the metric has been used in the window. */
    used: int64;

    /** The quota. Absent when the metric is not limited. */
    limit?: int64;
  }

  model DevSpaceUsageFigure {
    ...DevUsageFigure;
    space_id: DevId;
  }

  /** Paginated like every list, with tenant-wide totals beside the page rather than inside it. */
  model DevUsagePage {
    /** One figure per Space and metric, ordered by Space id, then metric. */
    data: DevSpaceUsageFigure[];
    next_cursor?: DevCursor;

    /** On the first page only, for a `tenant_admin` key without Space restrictions. */
    tenant_totals?: DevUsageFigure[];

    /** The account's plan. The `limit` of each figure is the plan's. */
    plan?: DevPlan;
  }

  /** How usage history is grouped. */
  union DevUsageHistoryGroup {
    "day",
    "key",
    "operation",
  }

  /**
   * Usage of one day, one API key or one operation. Exactly one of `day`, `api_key_id` and `operation` is present,
   * the one `group_by` asked for. Counts only: the history carries no prices and no amounts.
   */
  model DevUsageHistoryRow {
    /** With `group_by=day`: the UTC day. Every day of the window has a row, zero when nothing was used. */
    day?: plainDate;

    /** With `group_by=key`: the API key. `null` is usage that came through no key, such as requests from the console. */
    api_key_id?: DevId | null;

    /**
     * With `group_by=operation`: what the service's models were used for, such as `answer`, `embed`, `rerank`,
     * `distill`, `summarize`, `classify`, `ocr`, `asr`, `web_search` or `other`. New values may be added.
     */
    operation?: string;

    /** Authenticated API requests. Absent with `group_by=operation`: a request is not counted against an operation. */
    requests?: int64;

    /** Requests that ended with a 4xx status. Absent with `group_by=operation`. */
    client_errors?: int64;

    /** Requests that ended with a 5xx status. Absent with `group_by=operation`. */
    server_errors?: int64;

    /** Calls the service made to its models for this account, in requests and in background processing. */
    model_calls: int64;

    /** Model calls that failed. */
    model_errors: int64;
    input_tokens: int64;
    output_tokens: int64;

    /** Input and output tokens together. */
    total_tokens: int64;

    /** Seconds of audio transcribed. */
    audio_seconds: float64;

    /** Images recognised. */
    images: int64;

    /** Document pages recognised. */
    pages: int64;
  }

  model DevUsageHistoryPage {
    /** Ordered by `day`, by `api_key_id` (`null` first) or by `operation`, ascending. */
    data: DevUsageHistoryRow[];
    next_cursor?: DevCursor;
    group_by: DevUsageHistoryGroup;

    /** The first UTC day of the window. */
    from: plainDate;

    /** When the figures were read. The window ends here. */
    to: utcDateTime;
  }

  alias DevUsageHistoryWindow = {
    /** `day` by default. */
    @query group_by?: DevUsageHistoryGroup = "day";

    /** How many UTC days the window covers, today included: 1 to 30, 30 by default. */
    @minValue(1)
    @maxValue(30)
    @query
    days?: int32 = 30;
  };

  model DevLimit {
    /**
     * Stable limit name, such as `requests_per_minute_read`. `x-mirabase-limits` on this field lists every name with
     * its default, its scope, and what exceeding it returns (`exceeded`). A deployment can change the values; this
     * endpoint reports the ones in force. Request bodies are also read under a 180-second timeout, then 408
     * `request_timeout`, which this list does not report.
     */
    @extension("x-mirabase-limits", #{
      requests_per_minute_read: #{
        default: 1200,
        scope: "Per key: `GET`, `HEAD`, `search`, and `context` requests per minute; on the `free` plan 120 for the whole account",
        exceeded: "429 `rate_limited` with `limit: request_rate`"
      },
      requests_per_minute_write: #{
        default: 120,
        scope: "Per key: every other request per minute; on the `free` plan 60 for the whole account",
        exceeded: "429 `rate_limited` with `limit: request_rate`"
      },
      retrieval_concurrency: #{
        default: 8,
        scope: "Per principal: searches and context calls running at once; 2 on the free plan",
        exceeded: "429 `rate_limited` with `limit: concurrency`, after waiting up to 5 seconds for a slot"
      },
      agent_retrieval_concurrency: #{
        default: 8,
        scope: "Per Agent principal, in place of `retrieval_concurrency`",
        exceeded: "429 `rate_limited` with `limit: concurrency`, after waiting up to 5 seconds for a slot"
      },
      answer_concurrency: #{
        default: 6,
        scope: "Per principal: answers running at once; 3 on the free plan",
        exceeded: "429 `rate_limited` with `limit: concurrency`, after waiting up to 20 seconds for a slot"
      },
      space_write_concurrency: #{
        default: 4,
        scope: "Per Space: writes running at once",
        exceeded: "429 `rate_limited` with `limit: concurrency`, after waiting up to 1 second for a slot"
      },
      space_writes_per_month: #{
        default: 100000,
        scope: "Per Space: writes in a UTC calendar month",
        exceeded: "429 `quota_exceeded`"
      },
      tenant_writes_per_month: #{
        default: 1000000,
        scope: "Per account: writes in a UTC calendar month",
        exceeded: "429 `quota_exceeded`"
      },
      space_storage_bytes: #{
        default: 10737418240,
        scope: "Per Space: bytes stored",
        exceeded: "429 `quota_exceeded`"
      },
      tenant_storage_bytes: #{
        default: 107374182400,
        scope: "Per account: bytes stored",
        exceeded: "429 `quota_exceeded`"
      },
      tenant_model_tokens_per_month: #{
        default: 1000000,
        scope: "Per account on the `free` plan only: input and output tokens of the service's language-model calls for the account (answers, distillation, summaries, memory consolidation, context planning) in a UTC calendar month. Listed only when the plan sets it",
        exceeded: "429 `quota_exceeded` with `quota: model_tokens`; a processing step that needs the model fails with `quota_exceeded`"
      },
      tenant_model_spend_micro_usd_per_month: #{
        default: 2000000,
        scope: "Per account on the `free` plan only: every billable model call (language models, speech recognition, OCR, reranking, embeddings, web search) at the service's list prices, in millionths of a US dollar, in a UTC calendar month. Checked before each call; a long recording that does not fit is refused before it is transcribed. Listed only when the plan sets it",
        exceeded: "429 `quota_exceeded` with `quota: model_spend_micro_usd`; a processing step that needs the model fails with `quota_exceeded`"
      },
      tenant_queued_jobs: #{
        default: 10000,
        scope: "Per account: queued jobs that make content searchable (parsing, image, audio and video recognition, indexing, publishing); 500 on the `free` plan. The model work after a file is searchable (summaries, relations, memories) has its own limit of five times this number",
        exceeded: "429 `ingest_backlog`"
      },
      space_active_branches: #{
        default: 100,
        scope: "Per Space: active branches",
        exceeded: "409 `branch_limit_reached`"
      },
      branch_paths: #{
        default: 10000,
        scope: "Per branch: paths",
        exceeded: "409 `branch_too_large`"
      },
      branch_checkpoints: #{
        default: 100,
        scope: "Per branch: checkpoints",
        exceeded: "409 `checkpoint_limit_reached`"
      },
      branch_ttl_days: #{
        default: 30,
        scope: "Per branch: days without a write before it expires"
      },
      branch_reclaim_days: #{
        default: 7,
        scope: "Per branch: days from its end until it is reclaimed"
      },
      space_snapshots: #{
        default: 100,
        scope: "Per Space: snapshots",
        exceeded: "409 `too_many_snapshots`"
      },
      snapshot_files: #{
        default: 10000,
        scope: "Per snapshot: files",
        exceeded: "409 `snapshot_too_large`"
      },
      export_max_bytes: #{
        default: 4294967296,
        scope: "Per export: original bytes",
        exceeded: "409 `export_too_large`"
      },
      import_max_bytes: #{
        default: 1073741824,
        scope: "Per import: archive bytes",
        exceeded: "413 `archive_too_large`"
      },
      tenant_api_keys: #{
        default: 100,
        scope: "Per account: live keys",
        exceeded: "409 `tenant_limit_reached`"
      },
      tenant_principals: #{
        default: 200,
        scope: "Per account: principals",
        exceeded: "409 `tenant_limit_reached`"
      },
      tenant_spaces: #{
        default: 10000,
        scope: "Per account: Spaces not deleted",
        exceeded: "409 `tenant_limit_reached`"
      },
      team_members: #{
        default: 50,
        scope: "Per team: members (console)"
      },
      team_pending_invitations: #{
        default: 20,
        scope: "Per team: invitations waiting to be accepted (console)"
      },
      team_invitations_per_day: #{
        default: 100,
        scope: "Per team: invitations sent in a day (console)"
      },
      tenant_requests_per_minute_read: #{
        default: 12000,
        scope: "Per account: read requests per minute across all keys, 10 times `requests_per_minute_read`; on the `free` plan equal to `requests_per_minute_read` (120), not multiplied",
        exceeded: "429 `rate_limited` with `limit: request_rate`"
      },
      tenant_requests_per_minute_write: #{
        default: 1200,
        scope: "Per account: other requests per minute across all keys, 10 times `requests_per_minute_write`; on the `free` plan equal to `requests_per_minute_write` (60), not multiplied",
        exceeded: "429 `rate_limited` with `limit: request_rate`"
      },
      tenant_retrieval_concurrency: #{
        default: 80,
        scope: "Per account: searches and context calls running at once across all principals, 10 times `agent_retrieval_concurrency`",
        exceeded: "429 `rate_limited` with `limit: concurrency`, at once: the account total does not queue"
      }
    })
    name: string;

    /** The limit's value for this account. */
    value: int64;
  }

  model DevLimits {
    /** Every limit that applies to this account. */
    data: DevLimit[];

    /**
     * The account's plan. On `free`, `data` already shows the plan's figures, and `tenant_model_tokens_per_month` and
     * `tenant_model_spend_micro_usd_per_month` are listed.
     */
    plan?: DevPlan;
  }

  union DevAuditOutcome {
    "allowed",
    "denied",
    "failed",
  }

  /** Identifiers only. Audit events never contain user content. */
  model DevAuditEvent {
    id: DevId;

    /** Stable action name, such as `entry.read`, `acl.set`, or `api_key.revoke`. */
    action: string;

    /** How the action ended: `allowed`, `denied`, or `failed`. */
    outcome: DevAuditOutcome;

    /** The principal that acted. */
    principal_id: DevId;

    /** Absent when the request was not authenticated with an API key. */
    key_id?: DevId;

    /** Absent when the action has no single Space. */
    space_id?: DevId;

    /**
     * What was acted on: `entry`, `version`, `recall`, `tenant`, `tool`, `api_key`, `memory`, `principal`, `space`,
     * `branch`, `proposal`, `snapshot`, `webhook`, `job`, `dream`, or `developer_account`. New kinds can be added.
     */
    resource_kind: string;

    /** For `entry` and `version` this is the Entry id; `version_id` names the version. */
    resource_id?: DevId;

    version_id?: DevId;
    /** The request that caused the event, the same id error bodies carry as `request_id`. */
    request_id?: string;
    /** The client of that request, as in the request log (`GET /v2/request-logs`). Absent on older events. */
    client?: string;
    /** For `mcp`: the name the client gave in `initialize`. */
    client_name?: string;
    client_version?: string;
    /** When the event was recorded. */
    created_at: utcDateTime;
  }

  @tag("Identity")
  interface Identity {
    @get
    @route("/v2/whoami")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "none")
    @doc("The authenticated principal, the key in use, and the effective capabilities. Needs no capability, so a key that lost all of them can still see what it has left.")
    @summary("Read the current identity")
    whoami(...DevRequestHeaders):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevWhoami; } | DevReadErrors;
  }

  @route("/v2/principals")
  @tag("Principals")
  interface Principals {
    @get
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "none")
    @doc("Principals of this tenant, ordered by id. Requires `tenant_admin` and a key without Space restrictions. Needs no capability.")
    @summary("List principals")
    list(...DevPageQuery, ...DevRequestHeaders):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevPage<DevPrincipal>; } | DevReadErrors;

    @post
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "none")
    @doc("Create a principal. An Agent has its own ACL, memory, and audit identity. Requires `tenant_admin`. An account holds at most `tenant_principals` of them (`GET /v2/limits`); one more returns 409 `tenant_limit_reached`. Needs no capability.")
    @summary("Create a principal")
    create(@body body: DevCreatePrincipalRequest, ...DevWriteHeaders):
      { @statusCode _: 201; ...DevRateLimitHeaders; @body body: DevPrincipal; } | DevWriteErrors;

    @get
    @route("/{principal_id}")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "none")
    @doc("Read one principal. Requires `tenant_admin` and a key without Space restrictions. An id this tenant does not have returns 404 `not_found`. Needs no capability.")
    @summary("Read a principal")
    read(@path principal_id: DevId, ...DevRequestHeaders):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevPrincipal; } | DevReadErrors;

    @patch
    @route("/{principal_id}")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "none")
    @doc("Replace a principal's capabilities with `grant_capabilities`: what is not in the list is taken away. A key restricted to Spaces cannot call this. The change is written to the audit log. In an account with a team, an Admin acts by ownership: never on the Owner or another Admin; on another member, only to change capabilities or revoke keys, not to issue or rotate them; and only on the Agents and end users the Admin created. Anything else returns 403 `forbidden`, and a removed member can do none of this. Needs the `tenant_admin` role and no capability.")
    @summary("Update a principal's capabilities")
    update(@path principal_id: DevId, @body body: DevUpdatePrincipalRequest, ...DevWriteHeaders):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevPrincipal; } | DevWriteErrors;
  }

  @route("/v2/api-keys")
  @tag("API keys")
  interface ApiKeys {
    @get
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "none")
    @doc("Keys of this tenant, without their secrets, ordered by id. Requires `tenant_admin` and a key without Space restrictions. Needs no capability.")
    @summary("List keys")
    list(...DevPageQuery, ...DevRequestHeaders):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevPage<DevApiKey>; } | DevReadErrors;

    @post
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "none")
    @doc("Issue an API key. Only a `tenant_admin` can issue keys; an Agent cannot issue its own. An account holds at most `tenant_api_keys` live keys (`GET /v2/limits`); one more returns 409 `tenant_limit_reached`. With prepaid tokens on, a key with a token limit cannot issue keys (403 `key_token_limited`). In an account with a team, an Admin acts by ownership: never on the Owner or another Admin; on another member, only to change capabilities or revoke keys, not to issue or rotate them; and only on the Agents and end users the Admin created. Anything else returns 403 `forbidden`, and a removed member can do none of this. Needs no capability.")
    @summary("Create a key")
    create(@body body: DevCreateApiKeyRequest, ...DevWriteHeaders):
      { @statusCode _: 201; ...DevRateLimitHeaders; @body body: DevIssuedApiKey; } | DevWriteErrors;

    @get
    @route("/{key_id}")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "none")
    @doc("Read one key's record, without its secret; the token is returned only once, when the key is issued or rotated. Requires `tenant_admin` and a key without Space restrictions. An id this tenant does not have returns 404 `not_found`. Needs no capability.")
    @summary("Read a key")
    read(@path key_id: DevId, ...DevRequestHeaders):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevApiKey; } | DevReadErrors;

    @delete
    @route("/{key_id}")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "none")
    @doc("Revoke a key. Subsequent requests made with it return 401. Revoking an already revoked key returns it unchanged. A `tenant_admin` key can always revoke itself, even if it has Space restrictions. In an account with a team, an Admin acts by ownership: never on the Owner or another Admin; on another member, only to change capabilities or revoke keys, not to issue or rotate them; and only on the Agents and end users the Admin created. Anything else returns 403 `forbidden`, and a removed member can do none of this. Needs the `tenant_admin` role and no capability.")
    @summary("Revoke a key")
    revoke(@path key_id: DevId, ...DevRequestHeaders):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevApiKey; } | DevWriteErrors;

    @post
    @route("/{key_id}/rotate")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "none")
    @doc("Issue a replacement with the same principal, name, Spaces, metadata scope, and expiry, and revoke the old key in one transaction; capabilities the principal has lost since are left out. Rotating a revoked or expired key returns 409 `api_key_not_live`. A key cannot rotate itself (409 `self_rotation_not_allowed`): a lost response would leave nothing to authenticate with. Instead, issue a new key with `POST /v2/api-keys`, switch to it, and then revoke the old one. With prepaid tokens on, the new key keeps the old key's token limit and continues its usage, and a key with a token limit cannot rotate keys (403 `key_token_limited`). In an account with a team, an Admin acts by ownership: never on the Owner or another Admin; on another member, only to change capabilities or revoke keys, not to issue or rotate them; and only on the Agents and end users the Admin created. Anything else returns 403 `forbidden`, and a removed member can do none of this. Needs the `tenant_admin` role and no capability.")
    @summary("Rotate a key")
    rotate(@path key_id: DevId, ...DevWriteHeaders):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevIssuedApiKey; } | DevWriteErrors;
  }

  /**
   * Your account's processing queue: the jobs that turn what you wrote into searchable content (parse, index,
   * publish, and the index projection) and the model work after it (summaries, memories). Counts are
   * jobs, not files; one file is several jobs. For one file use `GET /v2/entries/{entry_id}/processing`.
   */
  @example(#{
    queued: 1240, due: 1180, delayed: 60, running: 4, paused: false, oldest_queued_seconds: 95, eta_seconds: 840,
    limit: 10000, as_of: utcDateTime.fromISO("2026-11-17T09:00:00Z"),
  })
  model DevAccountQueue {
    /** Jobs waiting: `due` ones plus `delayed` ones. */
    queued: int32;

    /** Jobs that can run now and wait for a worker. */
    due: int32;

    /** Jobs waiting for a retry backoff or a scheduled time. */
    delayed: int32;

    running: int32;

    /** True when the service operator paused processing for this account; nothing runs until it is resumed. */
    paused: boolean;

    paused_at?: utcDateTime;

    /** How long the oldest due job has been waiting. Absent with nothing due. */
    oldest_queued_seconds?: int32;

    /**
     * Estimated seconds until the due jobs are done, from the service's throughput over the last 15 minutes and this
     * account's fair share of it. An estimate: absent while paused or when there is no recent throughput to go by.
     */
    eta_seconds?: int32;

    /**
     * `tenant_queued_jobs`: past this many queued jobs that make content searchable (parsing, recognition, indexing,
     * publishing), writes get 429 `ingest_backlog`. Summaries, relations and memories queued after a file
     * is searchable count against their own limit of five times this number, so `queued` can be above `limit` while
     * writes are accepted.
     */
    limit: int32;

    as_of: utcDateTime;
  }

  /** How many items a bulk write put on the processing queue, and roughly how long the queue needs. */
  model DevQueueEstimate {
    /** Items that wrote a new version and so were queued for processing. */
    queued_items: int32;

    /** Estimated seconds until your account's due jobs are done (see `GET /v2/queue`). Absent when it cannot be estimated, and for a key limited to some Spaces or to metadata. */
    eta_seconds?: int32;

    /** Present and true when the service operator paused processing for your account. Never present for a key limited to some Spaces or to metadata. */
    paused?: boolean;
  }

  @tag("Usage")
  interface Usage {
    @get
    @route("/v2/queue")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:read")
    @doc("Your account's processing queue: how many jobs wait and run, whether processing is paused, the oldest wait, an estimate of how long the due jobs need, and the limit on queued jobs that make content searchable, past which writes get 429 `ingest_backlog`. Requires `tenant_admin` and a key without Space or metadata restrictions (403 `forbidden` otherwise). Needs `knowledge:read`.")
    @summary("Read your processing queue")
    queue(...DevRequestHeaders):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevAccountQueue; } | DevReadErrors;

    @get
    @route("/v2/usage")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:read")
    @doc("Metered usage per visible Space, ordered by Space id, then metric. A `tenant_admin` key without Space restrictions also gets `tenant_totals` on the first page. Needs `knowledge:read`.")
    @summary("Read usage")
    usage(...DevPageQuery, ...DevRequestHeaders):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevUsagePage; } | DevReadErrors;

    @get
    @route("/v2/usage/history")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:read")
    @doc("""
      Usage of the last 30 days, grouped by day, by API key or by operation: requests and the service's model usage
      (calls, tokens, audio seconds, images, pages). Counts only, no prices. A `tenant_admin` key without Space or
      metadata restrictions reads the whole account. Any other key reads only its own usage: its rows, and with
      `group_by=key` a single row. A key limited to a metadata scope gets 403 `scoped_key_route_unavailable`, as on
      `GET /v2/usage`. A cursor belongs to the `group_by` it was issued for (422 `validation_error` otherwise). Figures
      can trail a request by a few seconds. Needs `knowledge:read`.
      """)
    @summary("Read usage history")
    usageHistory(...DevUsageHistoryWindow, ...DevPageQuery, ...DevRequestHeaders):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevUsageHistoryPage; } | DevReadErrors;

    @get
    @route("/v2/usage/history/export")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:read")
    @doc("""
      The same figures as `GET /v2/usage/history` as one CSV file (RFC 4180, UTF-8, a header line, every row of the
      window, not paginated). The first column is `day`, `api_key_id` or `operation`; the others carry the names of
      the JSON fields, and `group_by=operation` has no request columns. The same rule decides whose usage a caller
      reads. Needs `knowledge:read`.
      """)
    @summary("Export usage history as CSV")
    usageHistoryExport(...DevUsageHistoryWindow, ...DevRequestHeaders):
      {
        @statusCode _: 200;
        ...DevRateLimitHeaders;
        @header contentType: "text/csv; charset=utf-8";

        /** `attachment` with a file name that carries the grouping and the first day. */
        @header("Content-Disposition") contentDisposition: string;

        @body body: string;
      } | DevReadErrors;

    @get
    @route("/v2/limits")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "none")
    @doc("The limits that apply to this account: this deployment's figures, lowered to the plan's where the plan sets one (`plan`). `tenant_requests_per_minute_*` and `tenant_retrieval_concurrency` are the account-wide totals on top of each key's own figures. Over a stored quota the API returns 429 `quota_exceeded` with `quota` naming it. Needs no capability: any valid key can read them.")
    @summary("Read limits")
    limits(...DevRequestHeaders):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevLimits; } | DevReadErrors;
  }

  @tag("Audit")
  interface Audit {
    @get
    @route("/v2/audit/events")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "none")
    @doc("Governance and access events, newest first, kept for 365 days. Requires `tenant_admin` and a key without Space restrictions. Needs no capability.")
    @summary("Read audit events")
    events(
      ...DevPageQuery,

      /** Only events in this Space. `default` names your default Space, as it does in a path. */
      @query space_id?: DevSpaceRef,

      /** Events by this key, and governance events on it: issuance, revocation, and rotation. */
      @query key_id?: DevId,

      /** Only events by this principal. */
      @query actor_id?: DevId,

      ...DevRequestHeaders,
    ): { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevPage<DevAuditEvent>; } | DevReadErrors;
  }
}
