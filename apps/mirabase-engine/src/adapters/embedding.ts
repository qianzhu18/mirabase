import { createHash } from "node:crypto"

// Imported from the migration directly, not through `db/db.js`: embedder selection needs it, and some tests replace
// `db/db.js` entirely (keeping only `openDb`).
import { EMBED_DIM } from "../migrations/schema-names.js"
import { ProviderRateLimitError, ProviderUnavailableError } from "../processing-contracts.js"
import { segmentForFts } from "@mirabase/lexical"
import {
  elapsedMs,
  estimateTokensFromChars,
  providerOfUrl,
  resolveProviderStage,
  admitProviderCall,
  unbilledMark,
  safeRecord,
  type ProviderCall,
  type ProviderCallRecorder,
  type ProviderName,
} from "../observability/provider-calls.js"
import { composeAbortSignal, raceWithAbort, throwIfAborted } from "./abort.js"
import { parseOpenAiUsage, type TokenUsage } from "./provider-usage.js"
import { providerRegistries } from "./registry/ports.js"
import { unknownProviderMessage } from "./registry/registry.js"
import { upstreamRequestOptions } from "./upstream-connections.js"

export type EmbedKind = "document" | "query"

export interface Embedder {
  readonly model: string
  /**
   * Dimensions of each vector. Defaults to `EMBED_DIM` (1024); built-in implementations set it from
   * `MIRABASE_EMBED_DIM`. Ingestion, vector collection creation and the startup probe all rely on it, so it must be the
   * dimension the implementation actually returns (`conformance.ts` checks).
   */
  readonly dimensions?: number
  embed(texts: readonly string[], kind: EmbedKind, signal?: AbortSignal): Promise<number[][]>
}

/** Returns the embedder's vector dimensions: its own value, or the default 1024. */
export function embedderDimensions(embedder: Pick<Embedder, "dimensions">): number {
  return embedder.dimensions ?? EMBED_DIM
}

/**
 * Returns the vector space label. A non-default dimension is appended (`dashscope:text-embedding-v4@768`,
 * `hash-v1@64`). The label is the identity of the vector space: `embeddings.model`, `doc_embeddings.model` and the
 * `model_id` on vector index points store it, candidates are filtered by it, and startup re-embedding uses it to detect
 * stale vectors (`ingest/reembed.ts`). The same model at another dimension is a different vector space; with an
 * unchanged label the old vectors would neither be re-embedded nor fit the new collection, and old content would
 * silently drop out of dense retrieval. At 1024 dimensions the label is unchanged, so existing deployments keep their
 * vectors.
 */
export function vectorSpaceLabel(label: string, dimensions: number): string {
  return dimensions === EMBED_DIM ? label : `${label}@${String(dimensions)}`
}

/**
 * Adds the dimension to a plugin's label when it is missing (`vectorSpaceLabel`); a label that already ends with the
 * dimension is left alone.
 */
function withVectorSpaceLabel(embedder: Embedder): Embedder {
  const dimensions = embedderDimensions(embedder)
  const model = vectorSpaceLabel(embedder.model, dimensions)
  if (model === embedder.model || embedder.model.endsWith(`@${String(dimensions)}`)) return embedder
  return {
    model,
    ...(embedder.dimensions === undefined ? {} : { dimensions: embedder.dimensions }),
    embed: (texts, kind, signal) => embedder.embed(texts, kind, signal),
  }
}

export const EMBED_DIM_ENV = "MIRABASE_EMBED_DIM"
/** The range both the vector index and the main database can hold (same as the CHECK in migration 0125). */
export const MIN_EMBED_DIM = 8
export const MAX_EMBED_DIM = 4096

/**
 * Resolves `MIRABASE_EMBED_DIM`, the embedding dimension (default 1024). Changing it changes the vector space: the
 * vector collection must be created at the new dimension (the engine fails to start on a collection with the wrong
 * dimension, `search-projection/qdrant/collection.ts`) and all content must be re-embedded. An invalid value fails at
 * startup instead of falling back, because a fallback to 1024 would fail only at the first ingestion.
 */
export function resolveEmbeddingDimension(env: Readonly<Record<string, string | undefined>>): number {
  const raw = env[EMBED_DIM_ENV]?.trim()
  if (raw === undefined || raw === "") return EMBED_DIM
  const parsed = Number(raw)
  if (!Number.isInteger(parsed) || String(parsed) !== raw || parsed < MIN_EMBED_DIM || parsed > MAX_EMBED_DIM) {
    throw new Error(`${EMBED_DIM_ENV}=${raw} is invalid; use an integer from ${String(MIN_EMBED_DIM)} to ${String(MAX_EMBED_DIM)}`)
  }
  return parsed
}

type EnvMap = Record<string, string | undefined>

/** Wiring for the provider call ledger (`observability/provider-calls.ts`). Nothing is recorded when omitted. */
export type EmbedderTelemetryOptions = {
  readonly recorder?: ProviderCallRecorder
  /** Process-wide limit on in-flight embedding requests (`MIRABASE_EMBED_MAX_INFLIGHT`); see `createEmbedInflight`. */
  readonly inflight?: EmbedInflight
}

/**
 * Process-wide limit on in-flight embedding requests. Each `embed` call sends several batches concurrently
 * (`embedConcurrencyFor`), so several indexing workers together can send dozens of requests at once, hit the provider's
 * per-minute limit, and force the whole index job to retry with minute-level backoff, wasting the batches already
 * embedded. With the limit all jobs share one queue and extra batches wait in the process. Unlimited when unset.
 */
export type EmbedInflight = { readonly run: <T>(work: () => Promise<T>) => Promise<T> }

export function createEmbedInflight(limit: number): EmbedInflight {
  let active = 0
  const waiting: (() => void)[] = []
  return {
    async run(work) {
      if (active >= limit) await new Promise<void>((resolve) => waiting.push(resolve))
      active += 1
      try {
        return await work()
      } finally {
        active -= 1
        waiting.shift()?.()
      }
    },
  }
}

export function resolveEmbedMaxInflight(env: Readonly<Record<string, string | undefined>>): number | undefined {
  const raw = env["MIRABASE_EMBED_MAX_INFLIGHT"]?.trim()
  if (raw === undefined || raw === "") return undefined
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 1 || value > 256) {
    throw new Error(`MIRABASE_EMBED_MAX_INFLIGHT=${raw} is invalid; expected an integer from 1 to 256 (unset means no limit)`)
  }
  return value
}

/**
 * Records one ledger row per embedding batch. The stage follows `kind` (query or index) unless the call site pinned one
 * (re-embedding, startup probe). Input tokens are estimated from the characters sent when the response has no `usage`.
 */
function recordEmbedCall(
  recorder: ProviderCallRecorder | undefined,
  call: {
    readonly provider: ProviderName
    readonly model: string
    readonly kind: EmbedKind
    readonly texts: readonly string[]
    readonly ok: boolean
    /** Only a call the provider accepted (2xx) can be billed; `undefined` means not accepted. */
    readonly reported: TokenUsage | undefined
    readonly accepted: boolean
    /** Status code from the provider; `undefined` when no response arrived. */
    readonly status: number | undefined
    /** `performance.now()` at send. */
    readonly started: number
    /** What `fetch` threw: a connection-stage failure means the request was never sent (`unbilledMark`). */
    readonly failure?: unknown
  },
): ProviderCall | undefined {
  if (recorder === undefined) return undefined
  const estimated = call.accepted && call.reported === undefined
  const chars = call.texts.reduce((sum, text) => sum + text.length, 0)
  const usage: TokenUsage | undefined = !call.accepted
    ? undefined
    : call.reported ?? { inputTokens: estimateTokensFromChars(chars), totalTokens: estimateTokensFromChars(chars) }
  const recorded: ProviderCall = {
    stage: resolveProviderStage(call.kind === "query" ? "embed_query" : "embed_index"),
    provider: call.provider,
    model: call.model,
    inputTokens: usage?.inputTokens,
    outputTokens: usage?.outputTokens,
    totalTokens: usage?.totalTokens,
    estimated,
    outcome: call.ok ? "ok" : "error",
    latencyMs: elapsedMs(call.started),
    ...unbilledMark({ charged: call.accepted, status: call.status, error: call.failure }),
  }
  safeRecord(recorder, recorded)
  return recorded
}

// Without a timeout, `fetch` waits forever on a hung upstream while the job keeps renewing its lease, so the entry
// stays in processing with no failure, retry or reason.
const EMBED_TIMEOUT_MS = 120_000

// One request with hundreds of texts overloads a local inference server or exceeds a cloud limit, and one long document
// yields over a hundred chunks, so batching is the normal case. This is the largest provider limit here; re-embedding
// uses it as its row batch size (ingest/reembed.ts).
export const DEFAULT_EMBED_BATCH_LIMIT = 64

// DashScope (Alibaba Cloud Model Studio), Singapore region.
//
// The identifier `dashscope` appears in provenance values, in `MIRABASE_EMBEDDING` and in the credential env names
// (`DASHSCOPE_API_KEY`, `DASHSCOPE_COMPAT_BASE_URL`).
//
// Fixed specifications:
//   - `text-embedding-v4` defaults to 1024 dimensions, so the vector collection width is unchanged, but switching
//     models still requires re-embedding everything.
//   - Up to 8,192 tokens per input, which covers the engine's 600/900-character chunks.
//   - The synchronous API accepts 10 inputs per request, not 64; sending 64 returns 400.
export const DASHSCOPE_EMBED_MODEL = "text-embedding-v4"
export const DASHSCOPE_SINGAPORE_BASE_URL = "https://dashscope-intl.aliyuncs.com/compatible-mode/v1"
const DASHSCOPE_BATCH_LIMIT = 10
const DASHSCOPE_MAINLAND_HOST = "dashscope.aliyuncs.com"

// Limited concurrency between batches. Sequential awaits make a long document's index stage wait on dozens of serial
// round trips.
//
// The concurrency is deliberately small: sending all batches at once hits rate limits, and a 429 (minute-level backoff
// for the whole entry) costs far more than the wall-clock time saved.
const DEFAULT_EMBED_CONCURRENCY = 3

/**
 * The in-flight quantity that matters is texts, not requests. The constant above was calibrated for batches of 64; with
 * a batch limit of 10 it would leave only 30 texts in flight and make a long document nearly serial.
 *
 * So concurrency is derived from the batch limit, keeping `DEFAULT_EMBED_CONCURRENCY × 64` texts in flight: small batch
 * limits get higher concurrency and large ones lower.
 *
 * Clamped on both sides: at least 1, at most 12. Higher would gamble on the upstream quota window.
 */
const EMBED_INFLIGHT_TEXTS = DEFAULT_EMBED_CONCURRENCY * DEFAULT_EMBED_BATCH_LIMIT
const MAX_EMBED_CONCURRENCY = 12

export function embedConcurrencyFor(batchLimit: number): number {
  if (!Number.isFinite(batchLimit) || batchLimit <= 0) return DEFAULT_EMBED_CONCURRENCY
  return Math.min(MAX_EMBED_CONCURRENCY, Math.max(1, Math.floor(EMBED_INFLIGHT_TEXTS / batchLimit)))
}

// Additional sources besides Retry-After. These headers are not standard and formats differ (seconds, unix timestamps,
// duration strings such as "6m0s"), so only plain numbers are accepted and read as seconds to wait. A misread is
// harmless: the job layer clamps out-of-range values.
const RATE_LIMIT_RESET_HEADERS = ["x-ratelimit-reset-tokens", "x-ratelimit-reset-requests"] as const

function numericHeader(value: string): number | undefined {
  const trimmed = value.trim()
  if (trimmed === "") return undefined
  const parsed = Number(trimmed)
  return Number.isFinite(parsed) ? parsed : undefined
}

// Prefers the upstream's recovery time for a 429. Both legal forms of RFC 9110 Retry-After (seconds and HTTP-date) are
// accepted. Returns `undefined` when absent, leaving the delay to the job layer's default.
function readRetryAfterSeconds(headers: Headers): number | undefined {
  const retryAfter = headers.get("retry-after")
  if (retryAfter !== null) {
    const seconds = numericHeader(retryAfter)
    if (seconds !== undefined) return seconds
    const deadline = Date.parse(retryAfter)
    if (!Number.isNaN(deadline)) return (deadline - Date.now()) / 1000
  }
  for (const name of RATE_LIMIT_RESET_HEADERS) {
    const raw = headers.get(name)
    if (raw === null) continue
    const seconds = numericHeader(raw)
    if (seconds !== undefined) return seconds
  }
  return undefined
}

async function embedInBatches(
  texts: readonly string[],
  limit: number,
  embedBatch: (batch: readonly string[], signal: AbortSignal | undefined) => Promise<number[][]>,
  signal: AbortSignal | undefined,
): Promise<number[][]> {
  // The batch workers start inside this function, so the stage pinned by `runWithProviderStage` follows the async
  // context into each batch's record.
  throwIfAborted(signal)
  const slices: (readonly string[])[] = []
  for (let start = 0; start < texts.length; start += limit) {
    slices.push(texts.slice(start, start + limit))
  }
  // Results are filled in by batch index, not completion order: vectors must align one-to-one with `texts`. A
  // misalignment raises no error and silently pairs each chunk with another's vector.
  const results = new Array<number[][] | undefined>(slices.length)
  let next = 0
  let failed = false
  const worker = async (): Promise<void> => {
    while (!failed) {
      throwIfAborted(signal)
      const index = next
      next += 1
      const slice = slices[index]
      if (slice === undefined) return
      try {
        results[index] = await embedBatch(slice, signal)
      } catch (error) {
        // Stop sending after one batch fails: the whole call will throw anyway, and more requests only worsen a rate
        // limit.
        failed = true
        throw error
      }
    }
  }
  const concurrency = Math.min(embedConcurrencyFor(limit), slices.length)
  await Promise.all(Array.from({ length: concurrency }, worker))
  const all: number[][] = []
  for (const [index, result] of results.entries()) {
    throwIfAborted(signal)
    if (result === undefined) throw new Error(`embed batch ${index} produced no vectors`)
    all.push(...result)
  }
  return all
}

// A dimension mismatch is a configuration error, not something to degrade around. Truncating or zero-padding to
// `EMBED_DIM` would silently corrupt the vector space with no query ever failing, so it fails immediately. The message
// carries the model, the actual dimension and the expected dimension.
/** A timeout (`TimeoutError`/`AbortError`) or a connection-level failure (undici's `fetch failed`). */
function isUnreachable(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  if (error instanceof ProviderRateLimitError || error instanceof ProviderUnavailableError) return false
  return error.name === "TimeoutError" || error.name === "AbortError" || (error instanceof TypeError && error.message === "fetch failed")
}

export class EmbeddingDimensionMismatchError extends Error {
  override readonly name = "EmbeddingDimensionMismatchError"

  constructor(
    readonly model: string,
    readonly actual: number,
    readonly expected: number,
  ) {
    super(embeddingDimensionMismatchMessage(model, actual, expected))
  }
}

// The message is shared with the startup probe, which reports the same fault for injected embedders that do not check
// themselves. Both must use identical wording.
export function embeddingDimensionMismatchMessage(
  model: string,
  actual: number,
  expected: number,
): string {
  return (
    `embedding dimension mismatch: ${model} returns ${actual} dimensions, but the Qdrant collection is configured for ${expected}. ` +
    `Use an embedding model with ${expected} dimensions, or change EMBED_DIM and migrate and re-embed the whole store` +
    `; the dimension is part of the collection configuration, not a runtime setting`
  )
}

// The single checkpoint for every provider's vectors: returns the vector unchanged when the shape is right, throws
// otherwise.
function assertEmbedDim(vec: readonly number[], model: string, expected: number = EMBED_DIM): number[] {
  if (vec.length !== expected) {
    throw new EmbeddingDimensionMismatchError(model, vec.length, expected)
  }
  return [...vec]
}

function normalize(vec: number[]): number[] {
  const norm = Math.sqrt(vec.reduce((sum, value) => sum + value * value, 0))
  if (norm === 0) return vec
  return vec.map((value) => value / norm)
}

// Deterministic offline embedder: hashed bag-of-tokens. Used by tests and as
// the last-resort fallback; recall quality comes from FTS in that mode.
export function createHashEmbedder(dimensions: number = EMBED_DIM): Embedder {
  return {
    model: vectorSpaceLabel("hash-v1", dimensions),
    ...(dimensions === EMBED_DIM ? {} : { dimensions }),
    async embed(texts, _kind, signal) {
      throwIfAborted(signal)
      return texts.map((text) => {
          throwIfAborted(signal)
          const vec = new Array<number>(dimensions).fill(0)
          for (const token of segmentForFts(text)) {
            throwIfAborted(signal)
            const digest = createHash("sha1").update(token).digest()
            const index = digest.readUInt32BE(0) % dimensions
            const sign = (digest.readUInt8(4) & 1) === 0 ? 1 : -1
            vec[index] = (vec[index] ?? 0) + sign
          }
          return normalize(vec)
        })
    },
  }
}

// Options for an OpenAI-compatible /v1/embeddings endpoint.
export type OpenAICompatibleEmbedderOptions = {
  /**
   * Provider name in the model label. The label is the identity of the vector space: `embeddings.model`,
   * `doc_embeddings.model` and the `model_id` on vector index points store it, the read path filters candidates by it
   * (`search-projection/qdrant/filter.ts`), and re-embedding uses it to detect stale vectors (`ingest/reembed.ts`). It
   * is also an externally visible provenance value, so a cloud provider must not be labelled "local".
   */
  readonly provider?: string
  /**
   * Maximum inputs per request; varies by provider (10 for the DashScope synchronous API, 64 for typical
   * OpenAI-compatible servers).
   */
  readonly batchLimit?: number
  /** Provider call ledger. */
  readonly recorder?: ProviderCallRecorder
  /** Vector dimensions, default 1024. A response with a different dimension is a configuration error and throws. */
  readonly dimensions?: number
  /**
   * Whether the request carries `dimensions` (default yes). Some model servers reject the field with 400; set
   * `MIRABASE_EMBED_SEND_DIMENSIONS=off` for them. The dimension of every vector is still checked; only server-side
   * truncation is no longer requested.
   */
  readonly sendDimensions?: boolean
  /**
   * Wire protocol. `openai`: `POST {base}/embeddings` with `{model, input, dimensions}`. `tei`: the native Hugging Face
   * Text Embeddings Inference API, `POST {base}/embed` with `{inputs, normalize, truncate}`, returning an array of
   * vectors.
   */
  readonly protocol?: "openai" | "tei"
  /** Process-wide in-flight limit; see `EmbedInflight`. */
  readonly inflight?: EmbedInflight
}

// Creates an embedder for an OpenAI-compatible /v1/embeddings endpoint (LM Studio, llama-server --embedding, or a cloud
// service with `MIRABASE_EMBED_API_KEY`; `createDashscopeEmbedder` uses it too).
//
// This path does not distinguish query from document: the OpenAI-compatible shape has no `input_type` field, so `kind`
// is ignored. Models that need asymmetric retrieval require a native integration.
export function createOpenAIEmbedder(
  baseUrl: string,
  model = "local-embed",
  apiKey = "",
  options: OpenAICompatibleEmbedderOptions = {},
): Embedder {
  const provider = options.provider ?? "local"
  const batchLimit = options.batchLimit ?? DEFAULT_EMBED_BATCH_LIMIT
  const dimensions = options.dimensions ?? EMBED_DIM
  const label = vectorSpaceLabel(`${provider}:${model}`, dimensions)
  const providerName = providerOfUrl(baseUrl, "openai_compatible")
  const tei = options.protocol === "tei"
  const url = `${baseUrl.replace(/\/$/, "")}/${tei ? "embed" : "embeddings"}`
  const requestBody = (texts: readonly string[]): unknown => tei
    ? { inputs: [...texts], normalize: true, truncate: true }
    : { model, input: [...texts], ...(options.sendDimensions === false ? {} : { dimensions }) }
  async function embedBatch(
    texts: readonly string[],
    kind: EmbedKind,
    callerSignal: AbortSignal | undefined,
  ): Promise<number[][]> {
    // Free-plan monthly model quota: reserve input tokens estimated from the characters to send
    // (`developer-api/model-budget.ts`); do not send when it does not fit.
    const admission = await admitProviderCall(options.recorder, () => ({
      stage: resolveProviderStage(kind === "query" ? "embed_query" : "embed_index"),
      provider: providerName,
      model,
      inputTokens: estimateTokensFromChars(texts.reduce((sum, text) => sum + text.length, 0)),
    }))
    const scope = composeAbortSignal(callerSignal, EMBED_TIMEOUT_MS)
    let accepted = false
    let status: number | undefined
    let reported: TokenUsage | undefined
    let ok = false
    let failure: unknown
    const started = performance.now()
    try {
      const response = await raceWithAbort(fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${apiKey === "" ? "local" : apiKey}`,
        },
        body: JSON.stringify(requestBody(texts)),
        signal: scope.signal,
        ...upstreamRequestOptions(),
      }), scope.signal)
      // Acceptance is decided when the response headers arrive: if reading the body fails after a 2xx, the upstream has
      // already billed, so the ledger still estimates from characters.
      accepted = response.ok
      status = response.status
      // A rate-limited response may not be JSON (gateways often return HTML). A bare `response.json()` would throw a
      // SyntaxError and lose the status code, so a 429 would be classified as an ordinary error. Parse failures are
      // swallowed only on error responses: a 200 with an unreadable body is a real failure (interrupted read) and must
      // surface.
      const raw = (await raceWithAbort(
        response.ok ? response.json() : response.json().catch(() => ({})),
        scope.signal,
      )) as unknown
      // TEI returns a bare array on success and `{error, error_type}` on failure (`error` is a string); both are mapped
      // to the OpenAI shape so the same checks apply.
      const body = (tei
        ? Array.isArray(raw)
          ? { data: (raw as unknown[]).map((embedding, index) => ({ embedding: embedding as number[], index })) }
          : { error: { message: typeof (raw as { error?: unknown } | null)?.error === "string" ? (raw as { error: string }).error : undefined } }
        : raw) as {
        data?: { embedding?: number[]; index?: number }[]
        error?: { message?: string | undefined }
      }
      reported = response.ok && !tei ? parseOpenAiUsage(body) : undefined
      const rows = body.data
      if (!response.ok || rows === undefined || rows.length !== texts.length) {
        const message = `${provider} embed failed (${response.status}): ${body.error?.message ?? "unknown"}`
        // A rate limit throws its own typed error. The status code is a structured fact; once formatted into a string
        // it can only be recovered by matching text, which breaks silently across providers and wordings.
        // Classification happens here and the delay is decided by the job layer (processing-contracts/rate-limit.ts).
        if (response.status === 429) {
          throw new ProviderRateLimitError(message, readRetryAfterSeconds(response.headers))
        }
        // A 5xx means the upstream failed this time, not that the texts are bad: the job layer retries at minute-level
        // intervals.
        if (response.status >= 500) throw new ProviderUnavailableError(message)
        throw new Error(message)
      }
      const ordered = [...rows].sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
      const vectors = ordered.map((row) => normalize(assertEmbedDim(row.embedding ?? [], label, dimensions)))
      ok = true
      return vectors
    } catch (error) {
      failure = error
      // A timeout or connection failure also means the upstream is temporarily unavailable. A cancel by the caller does
      // not count.
      if (callerSignal?.aborted !== true && isUnreachable(error)) {
        throw new ProviderUnavailableError(`${provider} embed unavailable: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
      }
      throw error
    } finally {
      scope.dispose()
      const recorded = recordEmbedCall(options.recorder, { provider: providerName, model, kind, texts, ok, reported, accepted, status, started, failure })
      admission.release(recorded === undefined ? [] : [recorded])
    }
  }
  return {
    model: label,
    ...(dimensions === EMBED_DIM ? {} : { dimensions }),
    embed(texts, kind, signal) {
      const inflight = options.inflight
      return embedInBatches(texts, batchLimit, (batch, batchSignal) => inflight === undefined
        ? embedBatch(batch, kind, batchSignal)
        : inflight.run(() => embedBatch(batch, kind, batchSignal)), signal)
    },
  }
}

// The hostname decides the region. DashScope keys, hosts and model lists cannot be mixed across regions, and the
// mainland host (dashscope.aliyuncs.com) differs from the international one (dashscope-intl.aliyuncs.com) by five
// characters.
//
// A wrong host shows up neither in code nor in monitoring: requests succeed and vectors look normal, but the data lands
// in the wrong jurisdiction. So it is rejected at construction.
function assertOverseasDashscopeEndpoint(baseUrl: string): void {
  let hostname: string
  try {
    hostname = new URL(baseUrl).hostname.toLowerCase()
  } catch {
    throw new Error(`DashScope endpoint is not a valid URL: ${baseUrl}`)
  }
  if (hostname === DASHSCOPE_MAINLAND_HOST) {
    throw new Error(
      `refusing the DashScope mainland-China endpoint (${DASHSCOPE_MAINLAND_HOST}): private knowledge of users outside mainland China must not be sent there. `
        + `use the Singapore endpoint ${DASHSCOPE_SINGAPORE_BASE_URL}, `
        + `or the workspace domain https://{WorkspaceId}.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1`,
    )
  }
}

// Creates the DashScope (Alibaba Cloud Model Studio) Singapore embedder.
//
// The API is OpenAI-compatible, so it reuses the path above with three parameters: provider label, batch limit of 10,
// and regional endpoint.
export function createDashscopeEmbedder(
  apiKey: string,
  model = DASHSCOPE_EMBED_MODEL,
  baseUrl = DASHSCOPE_SINGAPORE_BASE_URL,
  telemetry: EmbedderTelemetryOptions = {},
  dimensions: number = EMBED_DIM,
): Embedder {
  assertOverseasDashscopeEndpoint(baseUrl)
  return createOpenAIEmbedder(baseUrl, model, apiKey, {
    provider: "dashscope",
    batchLimit: DASHSCOPE_BATCH_LIMIT,
    dimensions,
    ...(telemetry.recorder === undefined ? {} : { recorder: telemetry.recorder }),
    ...(telemetry.inflight === undefined ? {} : { inflight: telemetry.inflight }),
  })
}

// Cohere is retired for compliance, not merely deselected. There must be no branch that enables it when a key is
// present, and an explicit setting must not be silently ignored as a typo: it gets this message.
const COHERE_RETIRED_EMBEDDING_MESSAGE =
  "MIRABASE_EMBEDDING=cohere has been removed: Cohere's regional and personal-data terms do not allow this product to keep using it. "
  + "use MIRABASE_EMBEDDING=dashscope (text-embedding-v4 on the Singapore endpoint; needs DASHSCOPE_API_KEY). "
  + "changing provider invalidates every stored vector; re-embed the whole store"

/** TEI accepts at most 32 inputs per batch by default (its `--max-client-batch-size`). */
const TEI_BATCH_LIMIT = 32

function readSwitch(env: EnvMap, name: string): boolean {
  const raw = env[name]?.trim().toLowerCase()
  if (raw === undefined || raw === "" || raw === "on" || raw === "true" || raw === "1") return true
  if (raw === "off" || raw === "false" || raw === "0") return false
  throw new Error(`${name}=${raw} is invalid; use on or off`)
}

function positiveInt(env: EnvMap, name: string, fallback: number, max: number): number {
  const raw = env[name]?.trim()
  if (raw === undefined || raw === "") return fallback
  const parsed = Number(raw)
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > max) throw new Error(`${name}=${raw} is invalid; use an integer from 1 to ${String(max)}`)
  return parsed
}

export function createEmbedderFromEnv(env: EnvMap = process.env, telemetry: EmbedderTelemetryOptions = {}): Embedder {
  const mode = env["MIRABASE_EMBEDDING"]?.trim().toLowerCase() ?? "auto"
  const dashscopeKey = env["DASHSCOPE_API_KEY"]?.trim()
  const dashscopeModel = env["MIRABASE_DASHSCOPE_EMBED_MODEL"]?.trim() ?? ""
  const dashscopeBaseUrl = env["DASHSCOPE_COMPAT_BASE_URL"]?.trim() ?? ""
  const localEmbedURL = env["MIRABASE_EMBED_URL"]?.trim()
  const localEmbedModel = env["MIRABASE_EMBED_MODEL"]?.trim() ?? "local-embed"
  const localEmbedKey = env["MIRABASE_EMBED_API_KEY"]?.trim() ?? ""
  const dimensions = resolveEmbeddingDimension(env)
  const maxInflight = resolveEmbedMaxInflight(env)
  if (maxInflight !== undefined && telemetry.inflight === undefined) {
    telemetry = { ...telemetry, inflight: createEmbedInflight(maxInflight) }
  }

  const dashscope = (apiKey: string): Embedder =>
    createDashscopeEmbedder(
      apiKey,
      dashscopeModel === "" ? DASHSCOPE_EMBED_MODEL : dashscopeModel,
      dashscopeBaseUrl === "" ? DASHSCOPE_SINGAPORE_BASE_URL : dashscopeBaseUrl,
      telemetry,
      dimensions,
    )
  const recorderOption = {
    ...(telemetry.recorder === undefined ? {} : { recorder: telemetry.recorder }),
    ...(telemetry.inflight === undefined ? {} : { inflight: telemetry.inflight }),
  }
  // Without `MIRABASE_EMBED_SEND_DIMENSIONS` and `MIRABASE_EMBED_BATCH_LIMIT` the request body and batch size are the
  // defaults.
  const compatible = (provider: string, protocol: "openai" | "tei"): Embedder => {
    if (localEmbedURL === undefined || localEmbedURL === "") throw new Error(`MIRABASE_EMBEDDING=${mode} but MIRABASE_EMBED_URL is missing`)
    return createOpenAIEmbedder(localEmbedURL, protocol === "tei" && env["MIRABASE_EMBED_MODEL"] === undefined ? "tei" : localEmbedModel, localEmbedKey, {
      provider, protocol, dimensions,
      batchLimit: positiveInt(env, "MIRABASE_EMBED_BATCH_LIMIT", protocol === "tei" ? TEI_BATCH_LIMIT : DEFAULT_EMBED_BATCH_LIMIT, 2048),
      ...(protocol === "openai" && !readSwitch(env, "MIRABASE_EMBED_SEND_DIMENSIONS") ? { sendDimensions: false } : {}),
      ...recorderOption,
    })
  }

  if (mode === "hash") return createHashEmbedder(dimensions)
  if (mode === "cohere") throw new Error(COHERE_RETIRED_EMBEDDING_MESSAGE)
  if (mode === "dashscope") {
    if (dashscopeKey === undefined || dashscopeKey === "") {
      throw new Error("MIRABASE_EMBEDDING=dashscope but DASHSCOPE_API_KEY is missing")
    }
    return dashscope(dashscopeKey)
  }
  if (mode === "local") return compatible("local", "openai")
  // `openai`: the same OpenAI-compatible path with the provenance label `openai:` (`local:` is for services on the
  // local machine).
  if (mode === "openai") return compatible("openai", "openai")
  if (mode === "tei") return compatible("tei", "tei")
  if (mode !== "auto") {
    const plugin = providerRegistries.embedding.create(mode, { env, ...recorderOption })
    if (plugin !== undefined) return withVectorSpaceLabel(plugin)
    throw new Error(unknownProviderMessage("MIRABASE_EMBEDDING", mode, "embedding", providerRegistries.embedding))
  }
  // auto: DashScope when its key is set, otherwise an explicit OpenAI-compatible endpoint.
  //
  // `COHERE_API_KEY` has no effect in auto: a deployment with only that key falls to the unconfigured sentinel below.
  //
  // With nothing configured there is no silent fallback to hash, which would pollute the vector space: the engine
  // starts, but ingestion is rejected with what is missing. Offline mode requires an explicit
  // `MIRABASE_EMBEDDING=hash`.
  if (dashscopeKey !== undefined && dashscopeKey !== "") return dashscope(dashscopeKey)
  if (localEmbedURL !== undefined && localEmbedURL !== "") return compatible("local", "openai")
  return createUnconfiguredEmbedder()
}

export const UNCONFIGURED_EMBEDDER_MODEL = "unconfigured"

export const EMBEDDING_NOT_CONFIGURED_MESSAGE =
  "embedding is not configured; writes are refused so they do not pollute the vector space. Set MIRABASE_EMBEDDING=dashscope (needs DASHSCOPE_API_KEY) or local (needs MIRABASE_EMBED_URL), or set MIRABASE_EMBEDDING=hash explicitly for the offline fallback mode"

export function isEmbedderConfigured(embedder: Embedder): boolean {
  return embedder.model !== UNCONFIGURED_EMBEDDER_MODEL
}

// Sentinel for auto with no configuration: startup succeeds, the app layer rejects ingestion, and `embed` throws
// explicitly if a call slips through.
function createUnconfiguredEmbedder(): Embedder {
  return {
    model: UNCONFIGURED_EMBEDDER_MODEL,
    embed(_texts, _kind, signal) {
      throwIfAborted(signal)
      return Promise.reject(new Error(EMBEDDING_NOT_CONFIGURED_MESSAGE))
    },
  }
}
