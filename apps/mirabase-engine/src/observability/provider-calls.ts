import { AsyncLocalStorage } from "node:async_hooks"

import { currentTenantScope } from "@mirabase/database"

import { currentContext } from "./context.js"
import { callMicroUsd } from "../costs/call-spend.js"
import { tallyProviderCall } from "./provider-call-tally.js"

/**
 * Observation of external model calls.
 *
 * An adapter reports one `ProviderCall` per HTTP request (retries and fallback endpoints each count): stage, provider,
 * model, usage from the response (estimated from characters and flagged `estimated` when absent) and outcome. The
 * recorder reads the request context (tenant, client, request id, job) from the async context at `record` time
 * (`captureProviderCallContext`).
 *
 * This layer only observes: `record` returns synchronously and never throws, and a failed write does not affect the
 * call. Billing (`llm_usage_events`) is separate.
 */

export const PROVIDER_CALL_STAGES = [
  "answer",
  "distill",
  "summarize",
  "classify",
  "briefing",
  "consolidation",
  "embed_index",
  "embed_reembed",
  "embed_query",
  "rerank",
  "ocr",
  "asr",
  "web_search",
  // The planning step of the context compiler (`adapters/context-planner.ts`): a short generation inside a retrieval
  // request, kept apart from classification.
  "context_plan",
  "other",
] as const
export type ProviderCallStage = (typeof PROVIDER_CALL_STAGES)[number]

export const PROVIDER_NAMES = [
  "dashscope",
  "jina",
  "tinyfish",
  "anthropic",
  "gemini",
  "openai_compatible",
  "other",
] as const
export type ProviderName = (typeof PROVIDER_NAMES)[number]

export const PROVIDER_CALL_UNITS = ["calls", "images", "pages", "seconds"] as const
export type ProviderCallUnit = (typeof PROVIDER_CALL_UNITS)[number]

export type ProviderCallOutcome = "ok" | "error"

/**
 * One HTTP call, without request context. An absent usage field means the provider gave none and it could not be
 * estimated.
 */
export type ProviderCall = {
  readonly stage: ProviderCallStage
  readonly provider: ProviderName
  readonly model: string
  readonly inputTokens?: number | undefined
  readonly outputTokens?: number | undefined
  readonly totalTokens?: number | undefined
  readonly units?: number | undefined
  readonly unit?: ProviderCallUnit | undefined
  /** Usage is estimated from character counts, not taken from the provider response. */
  readonly estimated: boolean
  readonly outcome: ProviderCallOutcome
  /**
   * Milliseconds from sending this HTTP call until it ends (success, failure, timeout or cancellation) (migration
   * 0119). For an asynchronous job (file transcription), from submission to the last poll. Absent when the adapter
   * cannot measure it; `provider-ledger-audit.test.ts` requires every recording site to supply it.
   */
  readonly latencyMs?: number | undefined
  /**
   * The call is known to be unbilled: the provider refused it (non-2xx other than a gateway timeout, see
   * `refusedByProvider`), an asynchronous job was never created, or the request was never sent (see `neverSent`).
   * Meaningful only when all usage fields are empty; not stored. Settlement uses it to tell "known to cost nothing"
   * from "cost unknown": a call with neither usage nor this mark is charged at the reserved estimate
   * (`unconfirmedUsage`).
   */
  readonly unbilled?: true | undefined
}

/**
 * Reports whether the provider answered with a non-2xx status, which confirms that the call did not complete and is not
 * billed. Gateway timeouts (504, 524) do not count: the model behind the gateway may still run and bill. Neither does a
 * missing response (`undefined`).
 */
export function refusedByProvider(status: number | undefined): boolean {
  return status !== undefined && (status < 200 || status >= 300) && status !== 504 && status !== 524
}

/**
 * Connection-stage failures: TCP connect, name resolution, TLS handshake. No byte of the request body was sent, so the
 * provider cannot bill. Failures after sending (connection reset, header timeout, cancellation) are excluded because
 * the provider may have received the request.
 */
const NEVER_SENT_CODES: ReadonlySet<string> = new Set([
  "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "EHOSTDOWN", "ENETDOWN", "EADDRNOTAVAIL",
  "UND_ERR_CONNECT_TIMEOUT",
  "CERT_HAS_EXPIRED", "CERT_NOT_YET_VALID", "DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "UNABLE_TO_GET_ISSUER_CERT", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "ERR_TLS_CERT_ALTNAME_INVALID", "ERR_SSL_WRONG_VERSION_NUMBER",
])

/**
 * Reports whether the error shows that the request was never sent. `fetch` puts the underlying reason on `cause`; a
 * multi-address failure is an `AggregateError`, and every address must have failed at the connection stage. Anything
 * unrecognized returns false, so the reservation is charged.
 */
export function neverSent(error: unknown, depth = 0): boolean {
  if (typeof error !== "object" || error === null || depth > 5) return false
  const code = (error as { readonly code?: unknown }).code
  if (typeof code === "string" && NEVER_SENT_CODES.has(code)) return true
  const errors = (error as { readonly errors?: unknown }).errors
  if (Array.isArray(errors) && errors.length > 0 && errors.every((inner) => neverSent(inner, depth + 1))) return true
  return neverSent((error as { readonly cause?: unknown }).cause, depth + 1)
}

/**
 * The single definition of the `unbilled` mark for adapters: there is no usage to record (`charged` is false) and the
 * provider refused or the request was never sent. `error` is what `fetch` threw. No status and no connection-stage
 * failure means the request was sent without an answer, which is not marked.
 */
export function unbilledMark(input: { readonly charged: boolean; readonly status: number | undefined; readonly error?: unknown }): { readonly unbilled?: true } {
  if (input.charged) return {}
  if (refusedByProvider(input.status)) return { unbilled: true }
  return input.status === undefined && neverSent(input.error) ? { unbilled: true } : {}
}

/**
 * Placeholder row passed to `release` when a reservation sent no request and recorded no row. It is never written to
 * the ledger; it only tells settlement that nothing was spent, as opposed to nothing being known.
 */
export const CALL_NOT_SENT: ProviderCall = {
  stage: "other", provider: "other", model: "not-sent", estimated: false, outcome: "error", unbilled: true,
}

function hasUsage(call: ProviderCall): boolean {
  return call.inputTokens !== undefined || call.outputTokens !== undefined || call.totalTokens !== undefined || call.units !== undefined
}

/**
 * The single settlement rule for reservations: whatever the provider may still bill is charged at the reserved estimate
 * unless the provider confirms less.
 *
 * When every row in `recorded` has usage or is confirmed `unbilled`, the usage is known and the result is `undefined`:
 * the reservation is released and the ledger counts. Otherwise (a sent call was canceled, timed out or lost its
 * connection, an abandoned transcription has no duration, or no row was recorded) the result is the unaccounted
 * remainder: the estimate minus recorded usage of the same kind, per field, never below 0. The caller records it as one
 * `estimated` row and releases the reservation. An all-zero remainder is also `undefined`.
 *
 * When one reservation covers several requests (`estimate.perRequest`, such as the pages of an OCR slice), each unclear
 * row is charged at most one request's share. With no rows recorded the request count is unknown and the whole
 * remainder is charged.
 */
export function unconfirmedUsage(estimate: ProviderCallEstimate, recorded: readonly ProviderCall[]): ProviderCallEstimate | undefined {
  if (recorded.length > 0 && recorded.every((call) => call.unbilled === true || hasUsage(call))) return undefined
  const sum = (pick: (call: ProviderCall) => number | undefined): number =>
    recorded.reduce((total, call) => total + Math.max(0, pick(call) ?? 0), 0)
  const unknown = recorded.filter((call) => call.unbilled !== true && !hasUsage(call)).length
  const each = recorded.length === 0 ? undefined : estimate.perRequest
  const rest = (reserved: number | undefined, used: number, perRequest?: number): number => {
    const left = Math.max(0, Math.ceil((reserved ?? 0) - used))
    return each === undefined ? left : Math.min(left, Math.ceil(Math.max(0, perRequest ?? 0) * unknown))
  }
  const inputTokens = rest(estimate.inputTokens, sum((call) => call.inputTokens), each?.inputTokens)
  const outputTokens = rest(estimate.outputTokens, sum((call) => call.outputTokens), each?.outputTokens)
  const totalTokens = rest(estimate.totalTokens, sum((call) => call.totalTokens), each?.totalTokens)
  const units = estimate.unit === undefined ? 0 : rest(estimate.units, sum((call) => call.unit === estimate.unit ? call.units : undefined))
  if (inputTokens + outputTokens + totalTokens + units === 0) return undefined
  return {
    stage: estimate.stage, provider: estimate.provider, model: estimate.model,
    ...(inputTokens > 0 ? { inputTokens } : {}),
    ...(outputTokens > 0 ? { outputTokens } : {}),
    ...(totalTokens > 0 ? { totalTokens } : {}),
    ...(units > 0 && estimate.unit !== undefined ? { units, unit: estimate.unit } : {}),
  }
}

export function elapsedMs(started: number): number {
  return Math.max(0, Math.round(performance.now() - started))
}

export interface ProviderCallRecorder {
  /** Synchronous, never throws, does not wait for the write. */
  record(call: ProviderCall): void
  /**
   * Reserves the usage of a call before it is sent (the monthly model quota of the free plan). `estimate` is lazy:
   * unmetered tenants never evaluate it. Throws `ModelQuotaExceededError` (429 `quota_exceeded`) when the reservation
   * does not fit, and the call is not sent. A recorder without this method admits everything. Adapters call it only
   * through `admitProviderCall`.
   */
  admit?(estimate: ProviderCallEstimator, options?: ProviderAdmissionOptions): Promise<ProviderCallAdmission>
}

/**
 * Usage estimate made before a call is sent, shaped like the usage fields of `ProviderCall`. It is priced by
 * `developer-api/model-budget.ts` and only affects the reservation: once the call is in the ledger, the quota counts
 * actual usage.
 */
export type ProviderCallEstimate = {
  readonly stage: ProviderCallStage
  readonly provider: ProviderName
  readonly model: string
  readonly inputTokens?: number | undefined
  readonly outputTokens?: number | undefined
  readonly totalTokens?: number | undefined
  readonly units?: number | undefined
  readonly unit?: ProviderCallUnit | undefined
  /**
   * Token reservation of one request when the reservation covers several (one OCR page). Used only by settlement
   * (`unconfirmedUsage`) to cap what an unclear row adds. Not part of the reserved amount and not stored. Absent for
   * reservations in seconds (transcription).
   */
  readonly perRequest?: { readonly inputTokens?: number; readonly outputTokens?: number; readonly totalTokens?: number } | undefined
}

/**
 * Lazy estimate, evaluated only for metered tenants. May be asynchronous (transcription measures the audio duration
 * first).
 */
export type ProviderCallEstimator = () => ProviderCallEstimate | Promise<ProviderCallEstimate>

export type ProviderAdmissionOptions = {
  /**
   * Longest possible duration of the call in seconds; the reservation's `expires_at` is derived from it. Defaults to
   * the longest model stream plus a margin. A reservation that expires unsettled still counts toward the monthly usage,
   * because the provider may have billed it (see `model-budget.ts`).
   */
  readonly ttlSeconds?: number
}

/**
 * A reservation. After the call is recorded (`safeRecord`), call `release` with the same recorded row objects. It is
 * synchronous, never throws, and only the first call counts. Settlement follows `unconfirmedUsage`. Pass an empty array
 * when nothing was recorded, which charges the reservation, or `[CALL_NOT_SENT]` when no request was sent.
 */
export interface ProviderCallAdmission {
  release(recorded: readonly ProviderCall[]): void
}

export const NOOP_PROVIDER_CALL_ADMISSION: ProviderCallAdmission = { release() {} }

export const NOOP_PROVIDER_CALL_RECORDER: ProviderCallRecorder = { record() {} }

/**
 * The only way adapters reserve usage: before the external call of every recording site (`safeRecord`), with `release`
 * after recording; `provider-ledger-audit.test.ts` checks each file. A rejection (`ModelQuotaExceededError`)
 * propagates, and so does a failure to decide (database unreachable): a metered tenant whose quota cannot be checked
 * spends nothing.
 * Read-only work (`runWithoutProviderRecording`) neither records nor reserves; it calls no billed model.
 */
export async function admitProviderCall(
  recorder: ProviderCallRecorder | undefined,
  estimate: ProviderCallEstimator,
  options?: ProviderAdmissionOptions,
): Promise<ProviderCallAdmission> {
  if (recorder?.admit === undefined || recordingDisabled.getStore() === true) return NOOP_PROVIDER_CALL_ADMISSION
  return recorder.admit(estimate, options)
}

/**
 * The only way adapters call the recorder: a failing recorder must never throw into the model call path.
 */
export function safeRecord(recorder: ProviderCallRecorder | undefined, call: ProviderCall): void {
  // The tally counts the call whether or not the ledger records it. Spend is the call's reported usage at list price
  // (`costs/call-spend.ts`); a call with no usage adds nothing, and the estimate settlement adds for a call of unknown
  // cost (`unconfirmedUsage`) is not in it, so the metric can only undercount that case.
  tallyProviderCall(call.outcome, spendOf(call))
  if (recorder === undefined || recordingDisabled.getStore() === true) return
  try {
    recorder.record(call)
  } catch {
    // A failed observation is not a failed call.
  }
}

function spendOf(call: ProviderCall): number {
  try {
    return callMicroUsd(call, new Date().toISOString().slice(0, 10))
  } catch {
    return 0
  }
}

/** Read-only workloads must not enqueue provider-usage database writes. */
const recordingDisabled = new AsyncLocalStorage<boolean>()

export function runWithoutProviderRecording<T>(run: () => T): T {
  return recordingDisabled.run(true, run)
}

const stageStorage = new AsyncLocalStorage<ProviderCallStage>()

/**
 * Pins the stage of external calls made inside `run`. For call sites the adapter cannot tell apart: one embedder serves
 * both ingestion and re-embedding, one distiller serves both post-publish distillation and manual tidying.
 */
export function runWithProviderStage<T>(stage: ProviderCallStage, run: () => T): T {
  return stageStorage.run(stage, run)
}

export function resolveProviderStage(fallback: ProviderCallStage): ProviderCallStage {
  return stageStorage.getStore() ?? fallback
}

export type ProviderCallContext = {
  readonly tenant: string | null
  readonly client: string | null
  readonly requestId: string | null
  readonly jobId: string | null
  /** The key that made the call (migration 0119). In a job, the key of the request that enqueued it. */
  readonly apiKeyId: string | null
  readonly principalId: string | null
  /** Route template (`POST /v2/search`), not the real path. In a job, the route of the request that enqueued it. */
  readonly route: string | null
}

/**
 * Cost attribution of one request. A mutable slot: opened empty when the request arrives (`observability/http.ts`) and
 * filled by the auth middleware (`noteRequestAttribution`). The log context is immutable and created before auth, hence
 * a separate AsyncLocalStorage. For a job the worker opens the slot from three columns of the job row, so background
 * calls are attributed to the key of the enqueuing request.
 */
export type RequestAttribution = {
  tenant?: string
  apiKeyId?: string
  principalId?: string
  route?: string
  /** The request counts toward the hourly request totals (developer API only). */
  metered?: boolean
  /**
   * The Space that prepaid token usage is attributed to (`developer-api/billing/`). A route that touches a single Space
   * records it (`noteBillingSpace`); a job knows only the entry (`entryId`) and the ledger resolves its Space. Used
   * only for usage details.
   */
  spaceId?: string
  entryId?: string
  /**
   * Work that runs for the account as a whole, on purpose with no key (`runAsAccountWork`): the reason, from the allow-list
   * `ACCOUNT_WORK_REASONS`. Its charges count against the account's budget and balance only.
   */
  accountWork?: AccountWorkReason
  /**
   * The client that sent the request (migration 0140): its kind (the closed set of `request-logs/client.ts`), the name
   * an MCP client gave in `initialize`, and its version. Set by the developer API (`noteRequestClient`); absent in a
   * job, whose slot is opened from the job row, and with the developer API off.
   */
  client?: string
  clientName?: string
  clientVersion?: string
}

/**
 * Background work that may spend prepaid tokens with no key behind it, and why. Everything else
 * that reaches the billing gate runs in a request's or a job's attribution slot; a reserve outside any slot is logged
 * (`billing.unattributed_model_call`) and `billing-attribution-coverage.test.ts` keeps this list and its callers in step.
 */
export const ACCOUNT_WORK_REASONS = {
  scheduled_dream: "a scheduled memory dream run (no request started it; the account's settings did)",
  scheduled_knowledge: "a scheduled knowledge-layer run, such as topic naming (no request started it; a change in the Space did)",
} as const

export type AccountWorkReason = keyof typeof ACCOUNT_WORK_REASONS

const attributionStorage = new AsyncLocalStorage<RequestAttribution>()

/** Run `run` as the account's own background work (see `ACCOUNT_WORK_REASONS`): an attribution slot with no key. */
export function runAsAccountWork<T>(tenant: string, reason: AccountWorkReason, run: () => T): T {
  return attributionStorage.run({ tenant, accountWork: reason }, run)
}

/**
 * Runs `run` inside an attribution slot. The slot is the object passed in, which the caller reads afterwards; pass a
 * new one per request or job.
 */
export function runWithRequestAttribution<T>(slot: RequestAttribution, run: () => T): T {
  return attributionStorage.run(slot, run)
}

const SAFE_ATTRIBUTION_ID = /^[A-Za-z0-9._:-]{1,128}$/
const SAFE_ROUTE = /^[A-Z]{3,7} \/[A-Za-z0-9_./:*{}+?-]{0,190}$/

/**
 * Fills the current slot. Values that do not look like an id or a route template are skipped, since they are stored.
 * Does nothing outside a slot.
 */
export function noteRequestAttribution(fields: Omit<RequestAttribution, "metered"> & { readonly metered?: boolean }): void {
  const slot = attributionStorage.getStore()
  if (slot === undefined) return
  if (fields.tenant !== undefined && SAFE_ATTRIBUTION_ID.test(fields.tenant)) slot.tenant = fields.tenant
  if (fields.apiKeyId !== undefined && SAFE_ATTRIBUTION_ID.test(fields.apiKeyId)) slot.apiKeyId = fields.apiKeyId
  if (fields.principalId !== undefined && SAFE_ATTRIBUTION_ID.test(fields.principalId)) slot.principalId = fields.principalId
  if (fields.route !== undefined && SAFE_ROUTE.test(fields.route)) slot.route = fields.route
  if (fields.metered === true) slot.metered = true
}

const SAFE_CLIENT = /^[a-z][a-z0-9-]{0,31}$/
const SAFE_CLIENT_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/
const SAFE_CLIENT_VERSION = /^[0-9A-Za-z][0-9A-Za-z.+_/-]{0,31}$/

/**
 * Records the client of the current request in its slot. Values are stored, so anything outside the expected shape is
 * dropped; a call replaces what an earlier call noted. Does nothing outside a slot.
 */
export function noteRequestClient(client: { readonly client: string; readonly name?: string | undefined; readonly version?: string | undefined }): void {
  const slot = attributionStorage.getStore()
  if (slot === undefined || !SAFE_CLIENT.test(client.client)) return
  slot.client = client.client
  if (client.name !== undefined && SAFE_CLIENT_NAME.test(client.name)) slot.clientName = client.name
  else delete slot.clientName
  if (client.version !== undefined && SAFE_CLIENT_VERSION.test(client.version)) slot.clientVersion = client.version
  else delete slot.clientVersion
}

/**
 * The four attribution columns of a row written now (migration 0140): `key_id`, `client`, `client_name`,
 * `client_version`. All NULL outside a request or job; in a job only the key of the request that enqueued it is known.
 */
export function writeAttributionColumns(): readonly [string | null, string | null, string | null, string | null] {
  const slot = attributionStorage.getStore()
  return [slot?.apiKeyId ?? null, slot?.client ?? null, slot?.clientName ?? null, slot?.clientVersion ?? null]
}

/**
 * The one Space a request works in, for the usage breakdown of prepaid tokens. Several Spaces (a search across all of
 * them) or none: nothing is noted and the usage is not attributed to a Space. Never throws.
 */
export function noteBillingSpace(spaceIds: readonly string[] | undefined): void {
  const slot = attributionStorage.getStore()
  if (slot === undefined) return
  const only = spaceIds?.length === 1 ? spaceIds[0] : undefined
  if (only !== undefined && SAFE_ATTRIBUTION_ID.test(only)) slot.spaceId = only
  else delete slot.spaceId
}

/**
 * Reports whether a request slot is already open, as for an in-process forwarded request (an MCP tool calling `/v2`
 * through `app.request`). The inner request opens its own slot but is not counted again.
 */
export function insideRequestAttribution(): boolean {
  return attributionStorage.getStore() !== undefined
}

export function currentRequestAttribution(): Readonly<RequestAttribution> {
  return { ...attributionStorage.getStore() }
}

export function jobAttributionColumns(): readonly [string | null, string | null, string | null] {
  const slot = attributionStorage.getStore()
  return [slot?.apiKeyId ?? null, slot?.principalId ?? null, slot?.route ?? null]
}

/**
 * Captures the context at record time.
 *
 * - Tenant: the narrowed database scope when there is one (hosted requests and every job), otherwise the tenant in the
 *   log context (the process tenant of a single-tenant deployment), otherwise null (a startup probe, for example).
 * - Client: always `background` in a job and outside any request; in an HTTP request the validated `X-Mirabase-Client`,
 *   or null when absent.
 * - Request id: `x-request-id` of the HTTP request; in a job, that of the request that started it.
 */
export function captureProviderCallContext(): ProviderCallContext {
  const log = currentContext()
  const scope = currentTenantScope()
  const tenant = scope?.kind === "tenant" ? scope.tenant : (log?.tenant ?? null)
  const jobId = log?.job_id ?? null
  const client = jobId !== null || log === undefined ? "background" : (log.client ?? null)
  const attribution = attributionStorage.getStore()
  return {
    tenant: tenant === "" ? null : tenant,
    client,
    requestId: log?.request_id ?? null,
    jobId,
    apiKeyId: attribution?.apiKeyId ?? null,
    principalId: attribution?.principalId ?? null,
    route: attribution?.route ?? null,
  }
}

// --- X-Mirabase-Client ---------------------------------------------------------

export const CLIENT_PLATFORMS = ["mac", "ios", "android", "web", "extension", "mcp", "background", "unknown"] as const
const CLIENT_VERSION = /^[0-9A-Za-z.+-]{1,32}$/

/**
 * Parses `X-Mirabase-Client: <platform>[/<version>]`. The platform must be in `CLIENT_PLATFORMS`; the version is at
 * most 32 characters of `[0-9A-Za-z.+-]`. Anything else returns undefined, because the value is stored and
 * client-controlled. The platform is case-insensitive and stored in lowercase.
 */
export function parseClientHeader(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined
  const value = raw.trim()
  if (value === "" || value.length > 64) return undefined
  const slash = value.indexOf("/")
  const platform = (slash === -1 ? value : value.slice(0, slash)).toLowerCase()
  if (!(CLIENT_PLATFORMS as readonly string[]).includes(platform)) return undefined
  if (slash === -1) return platform
  const version = value.slice(slash + 1)
  return CLIENT_VERSION.test(version) ? `${platform}/${version}` : undefined
}

function hostnameOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase()
  } catch {
    return ""
  }
}

/**
 * Identifies the provider by endpoint host, falling back to the caller's `fallback`.
 */
export function providerOfUrl(url: string, fallback: ProviderName): ProviderName {
  const host = hostnameOf(url)
  if (host === "") return fallback
  if (host === "dashscope.aliyuncs.com" || host.endsWith(".aliyuncs.com")) return "dashscope"
  if (host === "jina.ai" || host.endsWith(".jina.ai")) return "jina"
  if (host === "tinyfish.ai" || host.endsWith(".tinyfish.ai")) return "tinyfish"
  if (host === "api.anthropic.com" || host.endsWith(".anthropic.com")) return "anthropic"
  if (host === "generativelanguage.googleapis.com") return "gemini"
  return fallback
}

/** About 2 characters per token, the same basis as `llm_usage_events`. */
export function estimateTokensFromChars(chars: number): number {
  return Number.isFinite(chars) && chars > 0 ? Math.ceil(chars / 2) : 0
}
