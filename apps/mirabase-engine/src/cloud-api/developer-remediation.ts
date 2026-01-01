import type { MiddlewareHandler } from "hono"
import { z } from "zod"

import { EngineError } from "../engine-error.js"
import { AuthBoundaryError } from "../access/auth/errors.js"
import { authContentNarrowed } from "../access/space-access.js"
import { IngestBacklogError } from "./usage-counters.js"
import type { CloudHonoEnv } from "./http.js"
import { developerDocUrl } from "../requests/developer-public-url.js"

/**
 * The guide is the documentation: `/llms.txt` needs no credentials, so a stuck agent can read it. The address is the
 * deployment's own (`developer-public-url.ts`): `MIRABASE_PUBLIC_BASE_URL` when set; otherwise the hosted service in
 * the hosted build and the relative `/llms.txt` in the open build. The request Host is never used.
 */
export { developerDocUrl } from "../requests/developer-public-url.js"

export type Remediation = { readonly action: string; readonly doc_url: string }

/**
 * Maps error codes to the next action. `action` is a stable interface that callers branch on; `message` is for people
 * and may change.
 */
export const REMEDIATION_ACTIONS: Readonly<Record<string, string>> = {
  unauthorized: "check_api_key",
  forbidden: "check_permissions",
  identity_override: "remove_identity_fields",
  not_found: "check_identifier",
  validation_error: "fix_request",
  invalid_request: "fix_request",
  // The path exists with other methods; `Allow` lists them.
  method_not_allowed: "fix_request",
  // The aggregate of the knowledge layer: the table or request cannot be computed exactly; read the rows instead.
  table_not_computable: "read_table_rows",
  unsupported_contract_version: "drop_contract_version",
  payload_too_large: "reduce_payload",
  request_timeout: "retry_later",
  deadline_exceeded: "retry_later",
  api_key_not_live: "issue_new_key",
  self_rotation_not_allowed: "issue_new_key_then_revoke",
  owner_membership_immutable: "keep_owner_membership",
  // The default Space cannot be deleted: `/v2/spaces/default` points to it and an account always needs one.
  default_space_protected: "keep_default_space",
  tenant_deleted: "stop_requests",
  rate_limited: "wait_and_retry",
  ingest_backlog: "wait_and_retry",
  quota_exceeded: "review_usage",
  tenant_limit_reached: "delete_unused_resources",
  invalid_path: "fix_path",
  path_too_long: "shorten_path",
  reserved_path: "choose_another_path",
  virtual_file: "use_memories_api",
  path_conflict: "choose_another_path",
  not_a_directory: "choose_another_path",
  move_into_descendant: "choose_another_path",
  copy_into_descendant: "choose_another_path",
  directory_not_empty: "set_recursive",
  subtree_too_large: "split_request",
  proposal_required: "request_direct_write_mode",
  too_many_open_proposals: "review_or_withdraw_proposals",
  proposal_conflict: "resubmit_proposal",
  proposal_closed: "stop_retrying",
  outside_write_root: "ask_owner_to_change_write_root",
  directory_is_write_root: "change_member_write_root",
  outside_read_root: "ask_owner_to_change_read_root",
  // Keys with a metadata scope (`key-metadata-scope.ts`): a different value written on a scope key, or a route outside
  // the allowlist.
  outside_metadata_scope: "omit_scope_metadata_keys",
  scoped_key_route_unavailable: "use_unscoped_key",
  // MCP OAuth: the connection lacks a scope (reauthorize); an `mbat_` token was sent to `/v2`; a governance action that
  // only static keys support was attempted on a connection key.
  insufficient_scope: "reauthorize_connection",
  token_audience_mismatch: "use_api_key",
  managed_key: "manage_in_console",
  directory_is_read_root: "change_member_read_root",
  write_root_outside_read_root: "set_write_root_inside_read_root",
  precondition_failed: "reread_and_retry",
  edit_no_match: "reread_and_retry",
  edit_ambiguous: "add_context_or_replace_all",
  unsupported_media_type: "use_put",
  patch_base_too_large: "use_put",
  view_not_available: "choose_another_view",
  content_url_unavailable: "use_content_endpoint",
  gone: "stop_retrying",
  content_not_ready: "wait_and_retry",
  evidence_changed: "retry_request",
  memory_pending_review: "review_memory_first",
  memory_already_reviewed: "stop_retrying",
  memory_superseded: "read_current_memory",
  undo_window_expired: "stop_retrying",
  undo_not_applicable: "undo_the_correction",
  memory_not_restorable: "stop_retrying",
  memory_held_by_forget_request: "undo_forget_request",
  memory_forgotten: "restore_memory",
  unknown_citation: "use_citations_from_pack",
  answer_unavailable: "retry_later",
  answer_not_configured: "use_context_with_your_model",
  model_failed: "retry_later",
  job_in_flight: "wait_and_retry",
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
  original_unavailable: "retry_later",
  space_busy: "wait_and_retry",
  // Another live Space already uses this `external_id`: look that Space up by it, or use another id.
  space_external_id_taken: "find_space_by_external_id",
  too_many_waiters: "wait_and_retry",
  cursor_expired: "resync_from_tree",
  spec_unavailable: "feature_not_enabled",
  terms_required: "accept_terms",
  terms_version_mismatch: "reload_terms",
  api_key_required: "use_api_key",
  origin_not_allowed: "use_console",
  account_suspended: "contact_support",
  account_pending_approval: "wait_for_approval",
  account_rejected: "contact_support",
  signup_closed: "wait_for_signup",
  signup_rate_limited: "wait_and_retry",
  signup_capacity_reached: "wait_and_retry",
  login_code_throttled: "wait_and_retry",
  // Too many GitHub login starts from one address (the hosted sign-in service). Appears only in the `auth_error`
  // returned to the console.
  login_throttled: "wait_and_retry",
  invalid_code: "request_new_code",
  email_unavailable: "retry_later",
  github_auth_failed: "restart_login",
  github_unavailable: "retry_later",
  turnstile_failed: "restart_login",
  // Disposable email addresses cannot sign up (the hosted sign-up service).
  email_domain_not_allowed: "restart_login",
  // The mailbox (`x+1@gmail.com` and `x@gmail.com` are the same) already has an account in the hosted service: log in
  // with the original address.
  email_already_registered: "restart_login",
  // Team (`/v2/team`, `/v2/auth/invitations`). Console-only operations that keys cannot reach; the actions are for the
  // console and for readers of the spec.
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
  // No live worker process when closing the account (`closeTeam` in `developer-team.ts`): nothing was changed.
  deletion_worker_unavailable: "retry_later",
  // Closing the account collided with another change to the same team (the database detected a deadlock and rolled
  // back).
  operation_in_progress: "retry_later",
  branch_not_found: "check_identifier",
  checkpoint_not_found: "check_identifier",
  branch_not_active: "open_new_branch",
  branch_name_taken: "choose_another_name",
  branch_limit_reached: "abandon_or_merge_branches",
  branch_too_large: "merge_or_split_branch",
  checkpoint_limit_reached: "open_new_branch",
  object_not_found: "check_identifier",
  checksum_mismatch: "fix_request",
  merge_conflict: "resolve_conflicts",
  merge_too_large: "split_request",
  too_many_jobs: "wait_and_retry",
  merge_in_progress: "wait_for_job",
  snapshot_not_found: "check_identifier",
  // Reads at a moment (`as_of`, `cloud-api/as-of.ts`): the moment is outside what is on record; the path a file had
  // then cannot be derived, or the Space has too much history to rebuild a tree, and the entry is read by id instead.
  as_of_out_of_range: "choose_time_within_history",
  as_of_unresolved: "read_by_entry_id",
  as_of_history_too_large: "read_by_entry_id",
  snapshot_name_taken: "choose_another_name",
  too_many_snapshots: "delete_unused_snapshots",
  snapshot_too_large: "review_usage",
  webhook_not_found: "check_identifier",
  too_many_webhooks: "delete_unused_webhooks",
  invalid_webhook_url: "fix_webhook_url",
  webhooks_unavailable: "feature_not_enabled",
  export_too_large: "split_request",
  artifact_not_ready: "wait_for_job",
  artifact_expired: "start_new_export",
  export_invalidated: "start_new_export",
  unsupported_archive: "use_tar_archive",
  archive_too_large: "split_archive",
  range_not_satisfiable: "fix_request",
  // Memory dreaming.
  dream_run_in_flight: "wait_for_job",
  dreaming_disabled: "enable_memory_dreaming",
  // Prepaid tokens (`developer-api/billing/`, only when enabled). The balance cannot cover this write, model call or
  // answer; waiting does not help. Reads of existing data never return this code.
  balance_insufficient: "top_up_balance",
  // Usage controls: the key's limit or the account's monthly budget is reached. Wait
  // for the next period or have an Owner or Admin raise it.
  key_token_limit_reached: "raise_key_limit",
  budget_exceeded: "raise_budget",
  // A key with a token limit cannot issue or rotate keys: use the console or a key without a limit.
  key_token_limited: "use_console",
  // The limit of a revoked, expired or rotated key cannot be changed: change the live key that replaced it.
  token_limit_frozen: "check_identifier",
  payment_provider_unavailable: "retry_later",
  billing_not_applicable: "stop_retrying",
  // Only the payment provider hits this: a wrong signature or timestamp window.
  signature_invalid: "check_webhook_secret",
  internal_error: "retry_later",
}

/**
 * These actions mean sending the same request again, so the envelope's `retryable` must agree. The default in
 * `errorBody` looks only at the status code and would say false for the 409 `evidence_changed` and the 404
 * `content_not_ready`. Some of these codes are also thrown on `/v1`, whose responses must not change, so the override
 * is applied at the `/v2` layer.
 */
const RETRY_ACTIONS: ReadonlySet<string> = new Set(["wait_and_retry", "retry_request", "retry_later"])

/**
 * The `conflict` code has many sources, and only an idempotency key conflict is solved by a new key. For other
 * conflicts (the entry moved to another Space, processing is busy) a new key would only collide again, so no action is
 * given. The cases are told apart by `field`, because the code is shared with `/v1` and cannot be split. Both spellings
 * occur: `/v1` upload and entry creation use `idempotency_key`.
 */
const IDEMPOTENCY_FIELDS: ReadonlySet<string | undefined> = new Set(["Idempotency-Key", "idempotency_key"])

export function remediationFor(code: string, field?: string): Remediation | undefined {
  const action = code === "conflict" && IDEMPOTENCY_FIELDS.has(field)
    ? "use_new_idempotency_key"
    // A create-only write (`If-None-Match: *`) met an existing file: rereading and retrying the same request fails again.
    : code === "precondition_failed" && field === "If-None-Match" ? "choose_another_path"
    : REMEDIATION_ACTIONS[code]
  return action === undefined ? undefined : { action, doc_url: developerDocUrl(code) }
}

/**
 * Which limit a 429 `rate_limited` refers to. Four limits share the code (request rate, per-Space write concurrency,
 * retrieval and answer concurrency, task records per hour), and how long to wait or whether to lower concurrency depends on which. The code is
 * shared with `/v1` and is not split; the `/v2` envelope adds `limit`. Concurrency errors all start with the same
 * message prefix (guarded by `limit-kind.test.ts`), which is how they are recognized here.
 */
export const CONCURRENCY_LIMIT_MESSAGE_PREFIX = "too many concurrent"
/** The hourly limit on task records per key (`TaskRecordLimitError` in `developer-limits.ts`), recognized the same way. */
export const TASK_RECORD_LIMIT_MESSAGE_PREFIX = "too many task records"
export type RateLimitKind = "request_rate" | "concurrency" | "task_records"

export function rateLimitKind(message: string | undefined): RateLimitKind {
  if (message?.startsWith(TASK_RECORD_LIMIT_MESSAGE_PREFIX) === true) return "task_records"
  return message?.startsWith(CONCURRENCY_LIMIT_MESSAGE_PREFIX) === true ? "concurrency" : "request_rate"
}

/**
 * Which quota a 429 `quota_exceeded` refers to: `writes` (writes this month), `storage_bytes`, `model_tokens` (model
 * tokens this month, free plan) or `model_spend_micro_usd` (model spend this month, free plan). The errors all read
 * "<Space|tenant> <quota> quota is exhausted…" (`usage-counters.ts`, `processing-contracts/quota-exceeded.ts`), which
 * is how they are recognized here; the `/v2` envelope adds `quota`. Unrecognized messages get none.
 */
export const QUOTA_KINDS = ["writes", "storage_bytes", "model_tokens", "model_spend_micro_usd"] as const
export type QuotaKind = (typeof QUOTA_KINDS)[number]

export function quotaKind(message: string | undefined): QuotaKind | undefined {
  const named = /^(?:Space|tenant) ([a-z_]+) quota is exhausted/u.exec(message ?? "")?.[1]
  return (QUOTA_KINDS as readonly string[]).includes(named ?? "") ? named as QuotaKind : undefined
}

/**
 * Error category (the envelope's `type`) for callers to branch on without deriving it from the status code. It is
 * determined by the status code, so every error has one and new codes need no registration. `code` gives the detail.
 */
export const DEVELOPER_ERROR_TYPES = ["invalid_request", "authentication", "permission", "not_found", "conflict", "rate_limit", "server"] as const
export type DeveloperErrorType = (typeof DEVELOPER_ERROR_TYPES)[number]

export function developerErrorType(status: number): DeveloperErrorType {
  if (status >= 500) return "server"
  if (status === 401) return "authentication"
  if (status === 403) return "permission"
  if (status === 404 || status === 410) return "not_found"
  if (status === 409 || status === 412) return "conflict"
  if (status === 429) return "rate_limit"
  return "invalid_request"
}

type RemediationFields = { readonly remediation?: Remediation; readonly retryable?: true }

function remediationFields(code: string, field?: string): RemediationFields {
  const remediation = remediationFor(code, field)
  if (remediation === undefined) return {}
  return RETRY_ACTIONS.has(remediation.action) ? { remediation, retryable: true } : { remediation }
}

/**
 * Errors of `files/batch` sit in the body of a 200 response where the middleware cannot see them, so this exposes the
 * same table.
 */
export function developerBatchRemediation(code: string, field?: string): RemediationFields {
  return remediationFields(code, field)
}

const ErrorEnvelopeSchema = z.object({
  error: z.object({ code: z.string(), field: z.string().optional(), message: z.string().optional() }).loose(),
}).strict()

/** The validation library's message for a missing field; it does not name the field. */
const MISSING_VALUE = /^Invalid input: expected [^,]+, received undefined$/u
/** Its message for a value of the wrong type, and for a discriminated union whose tag matches no member. */
const WRONG_TYPE = /^Invalid input: expected ([\w ]+), received ([\w ]+)$/u
const DISCRIMINATOR = /^Invalid discriminator value\. Expected (.+)$/u

function withArticle(type: string): string {
  if (type === "array" || type === "object" || type === "integer") return `an ${type}`
  return `a ${type}`
}

/**
 * The `message` of a validation error is the validation library's wording ("Invalid input: expected string, received
 * undefined") and does not name the field. Most callers pass only `message` to a person or model, so `/v2` adds the
 * field: a missing one reads "required", others are prefixed with the field. `field` is unchanged and `/v1` responses
 * do not pass through here.
 */
export function developerValidationMessage(message: string, field: string): string {
  if (MISSING_VALUE.test(message)) return `${field} is required`
  // The library's other default wordings, reworded for people.
  const wrongType = WRONG_TYPE.exec(message)
  if (wrongType !== null) return `${field} must be ${withArticle(wrongType[1] ?? "")}, not ${wrongType[2] ?? "this value"}`
  const discriminator = DISCRIMINATOR.exec(message)
  if (discriminator !== null) {
    const options = (discriminator[1] ?? "").split("|").map((option) => option.trim().replace(/^'(.*)'$/u, "\"$1\"")).filter((option) => option !== "")
    return options.length === 0 ? `${field} has an unsupported value` : `${field} must be one of ${options.join(", ")}`
  }
  // Hand-written validation messages usually name the field already; if any path segment occurs in the message, no
  // prefix is added.
  const named = field.split(".").some((segment) => !/^\d+$/u.test(segment) && message.includes(segment))
  return named ? message : `${field}: ${message}`
}

/** `unauthorized()`'s message, the same for every way a credential can be missing or wrong. */
const GENERIC_UNAUTHORIZED = "invalid or missing access token"

/**
 * Says which of the usual mistakes it was: no header, the key in `X-Api-Key`, a
 * scheme other than Bearer, or a key that is not valid. Only `/v2` and its `/mcp`: `/v1` keeps the one message.
 */
export function unauthorizedMessage(authorization: string | undefined, apiKeyHeader: string | undefined): string {
  const value = authorization?.trim() ?? ""
  if (value === "") {
    return apiKeyHeader === undefined
      ? "the Authorization header is missing; send Authorization: Bearer <API key>"
      : "the X-Api-Key header is not read; send the key as Authorization: Bearer <API key>"
  }
  if (!/^Bearer\s+\S/iu.test(value)) return "Authorization must use the Bearer scheme: Authorization: Bearer <API key>"
  return "the API key is not valid: it may be mistyped, expired or revoked"
}

function bearerChallengeFor(authorization: string | undefined): string {
  return /^Bearer\s+\S/iu.test(authorization?.trim() ?? "") ? 'Bearer realm="mirabase", error="invalid_token"' : 'Bearer realm="mirabase"'
}

/**
 * Adds `remediation` to `/v2` errors. Errors come from several places (handlers through `app.onError`, the rate limit
 * middleware, unmatched routes), so it is added at the outermost layer, leaving `errorBody`, which `/v1` shares,
 * unchanged.
 *
 * Must be the first middleware on `/v2`. Unrecognized responses pass through as is; the error path never creates new
 * errors.
 */
export function developerErrorRemediation(): MiddlewareHandler<CloudHonoEnv> {
  return async (context, next) => {
    await next()
    const response = context.res
    if (response.status < 400 || response.headers.get("content-type")?.startsWith("application/json") !== true) return
    const parsed = ErrorEnvelopeSchema.safeParse(await response.clone().json().catch(() => undefined))
    if (!parsed.success) return
    const fields = remediationFields(parsed.data.error.code, parsed.data.error.field)
    const headers = new Headers(response.headers)
    headers.delete("content-length")
    // A 405 must say what is allowed. The errors are thrown on the write path and arrive through `app.onError`, which
    // does not know `Allow`.
    if (parsed.data.error.code === "virtual_file") headers.set("allow", "GET, HEAD")
    const { code, message } = parsed.data.error
    // The recall layer names the Space list by its internal place (`scope.space_ids`); a `/v2` request calls it
    // `space_ids`.
    const field = parsed.data.error.field === "scope.space_ids" && context.req.path.startsWith("/v2/retrieval/")
      ? "space_ids"
      : parsed.data.error.field
    const renamed = field === parsed.data.error.field ? {} : { field }
    const reworded = code === "validation_error" && field !== undefined && message !== undefined
      ? { message: developerValidationMessage(message, field) }
      : {}
    const limit = code === "rate_limited" ? { limit: rateLimitKind(message) } : {}
    // A failed capability check names the capability; `/v1` keeps its envelope.
    // RFC 6750 §3: a `/v2` 401 names its scheme. Not on the MCP paths: there a
    // Bearer challenge tells an MCP client to start OAuth discovery, which only exists where MCP OAuth is on, and that
    // layer sets its own challenge with `resource_metadata` further in (`mcp-oauth.test.ts` pins the header's absence).
    if (response.status === 401 && context.req.path.startsWith("/v2/") && !headers.has("www-authenticate")) {
      headers.set("www-authenticate", bearerChallengeFor(context.req.header("authorization")))
    }
    const unauthenticated = code === "unauthorized" && message === GENERIC_UNAUTHORIZED
      ? { message: unauthorizedMessage(context.req.header("authorization"), context.req.header("x-api-key")) }
      : {}
    const capability = code === "forbidden" && context.error instanceof AuthBoundaryError ? context.error.requiredCapability : undefined
    const missing = capability === undefined ? {} : {
      required_capability: capability,
      message: `required capability is not granted: this credential lacks ${capability}`,
    }
    const quota = code === "quota_exceeded" ? quotaKind(message) : undefined
    // The account's queue is full: queued count, limit, whether it is paused and the estimated time to drain
    // (`IngestBacklogError` in `usage-counters.ts`).
    // Narrowed credentials only learn that the limit is reached (`IngestBacklogError.forNarrowedCaller`).
    const backlogError = code === "ingest_backlog" && context.error instanceof IngestBacklogError ? context.error : undefined
    const caller = context.get("cloudAuth")
    const backlog = backlogError === undefined ? {}
      : { queue: caller !== undefined && authContentNarrowed(caller) ? backlogError.forNarrowedCaller().backlog : backlogError.backlog }
    const type = { type: developerErrorType(response.status) }
    // All issues of the body validation: the error thrown by the handler is on `context.error`, recorded by Hono before
    // `onError`.
    const issues = response.status === 422 && context.error instanceof EngineError ? context.error.issues : undefined
    const errors = issues === undefined || issues.length === 0 ? {} : {
      errors: issues.map((issue) => ({
        ...issue,
        message: issue.field === undefined || issue.code !== "validation_error" ? issue.message : developerValidationMessage(issue.message, issue.field),
      })),
      // Errors for unknown keys carry no `field` (the validation library attributes them to the parent object); the
      // field of the first issue is used.
      ...(field === undefined && issues[0]?.field !== undefined ? { field: issues[0].field } : {}),
    }
    context.res = new Response(JSON.stringify({ error: { ...parsed.data.error, ...type, ...renamed, ...reworded, ...unauthenticated, ...limit, ...missing, ...(quota === undefined ? {} : { quota }), ...backlog, ...errors, ...fields } }), {
      status: response.status, headers,
    })
  }
}
