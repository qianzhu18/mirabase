import {
  elapsedMs,
  estimateTokensFromChars,
  admitProviderCall,
  CALL_NOT_SENT,
  neverSent,
  unbilledMark,
  resolveProviderStage,
  safeRecord,
  type ProviderCall,
  type ProviderCallEstimate,
  type ProviderCallRecorder,
} from "../observability/provider-calls.js"
import { log } from "../observability/logger.js"
import { isSpendRefused } from "../processing-contracts/balance-insufficient.js"
import { composeAbortSignal, raceWithAbort, throwIfAborted } from "./abort.js"
import { parseJinaUsage, type TokenUsage } from "./provider-usage.js"
import { providerOfUrl } from "../observability/provider-calls.js"
import { providerRegistries } from "./registry/ports.js"
import { upstreamRequestOptions } from "./upstream-connections.js"

/**
 * Rerank is billed by total tokens: the characters of the query and of every candidate are converted to tokens for the
 * reservation (the free plan's monthly model quota, `developer-api/model-budget.ts`).
 */
function rerankEstimate(provider: ProviderCallEstimate["provider"], model: string, query: string, candidates: readonly RerankCandidate[]): ProviderCallEstimate {
  const chars = query.length * candidates.length + candidates.reduce((sum, candidate) => sum + candidate.text.length, 0)
  return { stage: resolveProviderStage("rerank"), provider, model, totalTokens: estimateTokensFromChars(chars) }
}

export type RerankCandidate = {
  readonly index: number
  readonly text: string
}

// A reranked candidate: its original index plus the reranker's relevance
// score (0–1 for cross-encoders). `score` is absent for the noop reranker,
// which only preserves upstream order — callers then keep the original (RRF)
// score.
export type RerankResult = {
  readonly index: number
  readonly score?: number
}

export interface Reranker {
  readonly model: string
  rerank(
    query: string,
    candidates: readonly RerankCandidate[],
    topN: number,
    signal?: AbortSignal,
  ): Promise<RerankResult[]>
}

const RERANK_TIMEOUT_MS = 30_000

// Jina rerank. The deployment IaC pins `jina-reranker-v3.5` as `JinaRerankModel`, and this default must match it:
// otherwise environments with and without MIRABASE_RERANK_MODEL would run two different rerankers against the same
// quality gate.
export const JINA_RERANK_URL = "https://api.jina.ai/v1/rerank"
export const JINA_RERANK_MODEL = "jina-reranker-v3.5"

// The engine reranks chunks, not whole documents: a chunk targets 600 characters with a hard cap of 900 (chunk.ts), so
// the 2048-token truncation limit leaves ample room while keeping one abnormally long candidate from turning a rerank
// into a timeout.
const JINA_MAX_TOKENS_PER_DOC = 2048

type EnvMap = Record<string, string | undefined>

/** Wiring for the external call ledger (`observability/provider-calls.ts`). Nothing is recorded when omitted. */
export type RerankerTelemetryOptions = {
  readonly recorder?: ProviderCallRecorder
}

// Identity reranker keeps upstream (RRF) order; no relevance score of its own.
export function createNoopReranker(): Reranker {
  return {
    model: "none",
    async rerank(_query, candidates, topN, signal) {
      throwIfAborted(signal)
      return candidates.slice(0, topN).map((candidate) => ({ index: candidate.index }))
    },
  }
}

/**
 * The request was sent and then abandoned locally (the 1.5 s switch to the fallback reranker, caller cancellation, the
 * 30 s timeout): the upstream most likely still charged for it, so the ledger records one line estimated from the text
 * sent.
 */
function abandonedAfterSend(sent: boolean, signal: AbortSignal): boolean {
  return sent && signal.aborted
}

// Jina Reranker (https://api.jina.ai/v1/rerank).
//
// Returning a 0–1 relevance for every item is part of the contract: `selectAuthorizedRecallHits` derives
// `rerankApplied` from whether scores came back, and without scores it reports that and keeps the RRF fusion score
// rather than passing it off as relevance. So this either returns a score on every item or throws; it never returns an
// ordered but unscored result.
export function createJinaReranker(
  apiKey: string,
  model = JINA_RERANK_MODEL,
  telemetry: RerankerTelemetryOptions = {},
  url: string = JINA_RERANK_URL,
): Reranker {
  return {
    model: `jina:${model}`,
    async rerank(query, candidates, topN, callerSignal) {
      throwIfAborted(callerSignal)
      if (candidates.length === 0) return []
      const admission = await admitProviderCall(telemetry.recorder, () => rerankEstimate("jina", model, query, candidates))
      const scope = composeAbortSignal(callerSignal, RERANK_TIMEOUT_MS)
      // Ledger: one line per request. Without usage in the response it is estimated from the text sent (Jina bills by
      // token).
      let accepted = false
      let status: number | undefined
      let sent = false
      let reported: TokenUsage | undefined
      let ok = false
      // What `fetch` threw: a connection-stage failure means the request was not sent and the reservation is not
      // charged (`unbilledMark`).
      let failure: unknown
      const started = performance.now()
      try {
        sent = true
        const response = await raceWithAbort(fetch(url, {
          method: "POST",
          headers: {
            authorization: `Bearer ${apiKey}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            model,
            query,
            top_n: Math.min(topN, candidates.length),
            documents: candidates.map((candidate) => candidate.text),
            // Only order and scores are needed. Having the upstream echo documents and embeddings wastes bandwidth; the
            // authoritative text was just read from the main database under authorization.
            return_documents: false,
            return_embeddings: false,
            max_tokens_per_doc: JINA_MAX_TOKENS_PER_DOC,
          }),
          // Rerank is on the synchronous answer path: a hanging upstream leaves the user waiting.
          signal: scope.signal,
          ...upstreamRequestOptions(),
        }), scope.signal)
        // Acceptance is decided at the response headers: if reading the body fails after a 2xx (broken stream, corrupt
        // JSON, caller cancellation), the upstream has already charged, and the ledger estimates from the text sent.
        accepted = response.ok
        status = response.status
        // Jina's error body uses `detail` (an exhausted balance is 402 plus detail), not OpenAI's `error.message`.
        const body = (await raceWithAbort(response.json(), scope.signal)) as {
          results?: readonly { index: number; relevance_score: number }[]
          detail?: unknown
        }
        reported = response.ok ? parseJinaUsage(body) : undefined
        if (!response.ok || body.results === undefined) {
          const detail = body.detail ?? "unknown"
          throw new Error(
            `jina rerank failed (${response.status}): ${typeof detail === "string" ? detail : JSON.stringify(detail)}`,
          )
        }
        const ranked = body.results.map((result) => {
          const candidate = candidates[result.index]
          if (candidate === undefined) throw new Error("jina rerank returned out-of-range index")
          return { index: candidate.index, score: result.relevance_score }
        })
        ok = true
        return ranked
      } catch (error) {
        failure = error
        throw error
      } finally {
        const billed = accepted || abandonedAfterSend(sent, scope.signal)
        scope.dispose()
        let recorded: ProviderCall | undefined
        if (telemetry.recorder !== undefined) {
          const chars = query.length + candidates.reduce((sum, candidate) => sum + candidate.text.length, 0)
          const estimated = billed && reported === undefined
          const total = !billed ? undefined : (reported?.totalTokens ?? estimateTokensFromChars(chars))
          recorded = {
            stage: resolveProviderStage("rerank"),
            provider: "jina",
            model,
            totalTokens: total,
            estimated,
            outcome: ok ? "ok" : "error",
            latencyMs: elapsedMs(started),
            ...unbilledMark({ charged: billed, status, error: failure }),
          }
          safeRecord(telemetry.recorder, recorded)
        }
        admission.release(recorded === undefined ? [] : [recorded])
      }
    },
  }
}

// DashScope `qwen3-rerank` (native interface, same key as embeddings). It serves as the second reranker that takes over
// when Jina fails or slows down (`createFailoverReranker`), or directly as the primary (`MIRABASE_RERANK=dashscope`).
//
// Same contract as Jina: every item carries a 0–1 `relevance_score`, or the call throws. The scores of the two models
// are not on the same scale: the relevance floor (`MIRABASE_RERANK_MIN_SCORE`) is calibrated for Jina, so the number of
// candidates passing it changes with this model.
export const DASHSCOPE_RERANK_MODEL = "qwen3-rerank"
export const DASHSCOPE_RERANK_BASE_URL = "https://dashscope-intl.aliyuncs.com"
const DASHSCOPE_RERANK_PATH = "/api/v1/services/rerank/text-rerank/text-rerank"

export function createDashscopeReranker(
  apiKey: string,
  model = DASHSCOPE_RERANK_MODEL,
  baseUrl = DASHSCOPE_RERANK_BASE_URL,
  telemetry: RerankerTelemetryOptions = {},
  /** The full URL (`MIRABASE_RERANK_URL`). When given, `baseUrl` is not used. */
  fullUrl?: string,
): Reranker {
  // `DASHSCOPE_NATIVE_BASE_URL` is written the way recognition needs it, ending in `/api/v1`
  // (`recognition/dashscope.ts`). That suffix is removed here, otherwise the URL would contain `/api/v1/api/v1/...` and
  // every rerank would return 404.
  const url = fullUrl ?? `${baseUrl.replace(/(?<!\/)\/+$/u, "").replace(/\/api\/v1$/u, "")}${DASHSCOPE_RERANK_PATH}`
  return {
    model: `dashscope:${model}`,
    async rerank(query, candidates, topN, callerSignal) {
      throwIfAborted(callerSignal)
      if (candidates.length === 0) return []
      const admission = await admitProviderCall(telemetry.recorder, () => rerankEstimate("dashscope", model, query, candidates))
      const scope = composeAbortSignal(callerSignal, RERANK_TIMEOUT_MS)
      let accepted = false
      let status: number | undefined
      let sent = false
      let reported: TokenUsage | undefined
      let ok = false
      // What `fetch` threw: a connection-stage failure means the request was not sent and the reservation is not
      // charged (`unbilledMark`).
      let failure: unknown
      const started = performance.now()
      try {
        sent = true
        const response = await raceWithAbort(fetch(url, {
          method: "POST",
          headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
          body: JSON.stringify({
            model,
            input: { query, documents: candidates.map((candidate) => candidate.text) },
            parameters: { top_n: Math.min(topN, candidates.length), return_documents: false },
          }),
          signal: scope.signal,
          ...upstreamRequestOptions(),
        }), scope.signal)
        accepted = response.ok
        status = response.status
        const body = (await raceWithAbort(response.ok ? response.json() : response.json().catch(() => ({})), scope.signal)) as {
          output?: { results?: readonly { index: number; relevance_score: number }[] }
          message?: unknown
        }
        reported = response.ok ? parseJinaUsage(body) : undefined
        const results = body.output?.results
        if (!response.ok || results === undefined) {
          throw new Error(`dashscope rerank failed (${response.status}): ${typeof body.message === "string" ? body.message : "unknown"}`)
        }
        const ranked = results.map((result) => {
          const candidate = candidates[result.index]
          if (candidate === undefined) throw new Error("dashscope rerank returned out-of-range index")
          return { index: candidate.index, score: result.relevance_score }
        })
        ok = true
        return ranked
      } catch (error) {
        failure = error
        throw error
      } finally {
        const billed = accepted || abandonedAfterSend(sent, scope.signal)
        scope.dispose()
        let recorded: ProviderCall | undefined
        if (telemetry.recorder !== undefined) {
          const chars = query.length + candidates.reduce((sum, candidate) => sum + candidate.text.length, 0)
          recorded = {
            stage: resolveProviderStage("rerank"),
            provider: "dashscope",
            model,
            totalTokens: !billed ? undefined : (reported?.totalTokens ?? estimateTokensFromChars(chars)),
            estimated: billed && reported === undefined,
            outcome: ok ? "ok" : "error",
            latencyMs: elapsedMs(started),
            ...unbilledMark({ charged: billed, status, error: failure }),
          }
          safeRecord(telemetry.recorder, recorded)
        }
        admission.release(recorded === undefined ? [] : [recorded])
      }
    },
  }
}

/**
 * Self-hosted and third-party rerank services, in two wire protocols:
 *
 * - `openai`: `POST {url}` with `{model, query, documents, top_n, return_documents: false}`, returning `{results:
 *   [{index, relevance_score}]}`. The `/v1/rerank` of vLLM, Infinity, Xinference and LocalAI and the Jina and Cohere
 *   interfaces have this shape.
 * - `tei`: `POST {url}` of Hugging Face Text Embeddings Inference (usually `/rerank`) with `{query, texts, truncate:
 *   true}`, returning `[{index, score}]` for all candidates, highest score first. Scores pass through a sigmoid by
 *   default and lie between 0 and 1.
 *
 * The contract is the same as for Jina: every item carries a score, or the call throws. The relevance floor
 * (`MIRABASE_RERANK_MIN_SCORE`) is calibrated for Jina, so the number of candidates passing it changes with another
 * model; for a model whose scores are not between 0 and 1, turn the floor off (`off`) or recalibrate it.
 */
export type HttpRerankerOptions = {
  readonly url: string
  readonly protocol: "openai" | "tei"
  /** Used in the `model` label and in the request body (`openai` protocol). */
  readonly model: string
  readonly apiKey?: string
  /** Provider name in the `model` label; defaults to the protocol name. */
  readonly provider?: string
  readonly telemetry?: RerankerTelemetryOptions
  /**
   * Maximum candidates per request; more are sent as parallel requests and merged by score. Unset sends everything in
   * one request. TEI accepts only 32 by default (`--max-client-batch-size`; more returns 413), so the `tei` protocol
   * defaults to 32 when built from the environment.
   */
  readonly batchLimit?: number
}

/** Default maximum number of items TEI's `/rerank` accepts per request (its `--max-client-batch-size`). */
export const TEI_RERANK_BATCH_LIMIT = 32

/**
 * `MIRABASE_RERANK_BATCH_LIMIT`, `MIRABASE_RERANK_FALLBACK_BATCH_LIMIT`: an integer from 1 to 1000; an invalid value
 * fails at startup.
 */
function rerankBatchLimit(env: EnvMap, variable: string, fallback: number | undefined): number | undefined {
  const raw = env[variable]?.trim()
  if (raw === undefined || raw === "") return fallback
  const parsed = Number(raw)
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 1000) throw new Error(`${variable}=${raw} is invalid; use an integer from 1 to 1000`)
  return parsed
}

export function assertRerankUrl(url: string, variable: string): string {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new Error(`${variable}=${url} is not a valid URL`)
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new Error(`${variable} must be an http or https URL`)
  if (parsed.username !== "" || parsed.password !== "") throw new Error(`${variable} must not carry credentials; use the API key variable`)
  return url
}

export function createHttpReranker(options: HttpRerankerOptions): Reranker {
  const { url, protocol, model } = options
  const provider = options.provider ?? protocol
  const recorder = options.telemetry?.recorder
  const providerName = providerOfUrl(url, "openai_compatible")
  const batchLimit = options.batchLimit

  /**
   * One request: sends one batch of candidates and returns their scores (`index` is the candidate's own index). Each
   * request is one ledger line, appended to `rows`. The reservation is not made here: it covers the whole pool, see
   * `rerank` below.
   */
  async function scoreBatch(
    query: string, batch: readonly RerankCandidate[], limit: number, signal: AbortSignal | undefined, rows: ProviderCall[],
  ): Promise<{ readonly index: number; readonly score: number }[]> {
    const scope = composeAbortSignal(signal, RERANK_TIMEOUT_MS)
    const started = performance.now()
    let accepted = false
    let status: number | undefined
    let sent = false
    let reported: TokenUsage | undefined
    let ok = false
    let failure: unknown
    try {
      // A sibling batch already failed and the rerank was abandoned: this batch is not sent and has no ledger line.
      throwIfAborted(scope.signal)
      sent = true
      const body = protocol === "tei"
        ? { query, texts: batch.map((candidate) => candidate.text), truncate: true }
        : { model, query, top_n: limit, documents: batch.map((candidate) => candidate.text), return_documents: false }
      const response = await raceWithAbort(fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(options.apiKey === undefined || options.apiKey === "" ? {} : { authorization: `Bearer ${options.apiKey}` }),
        },
        body: JSON.stringify(body),
        signal: scope.signal,
        ...upstreamRequestOptions(),
      }), scope.signal)
      accepted = response.ok
      status = response.status
      const raw = (await raceWithAbort(response.ok ? response.json() : response.json().catch(() => ({})), scope.signal)) as unknown
      const rowsOf: readonly { readonly index?: unknown; readonly score?: unknown }[] | undefined = protocol === "tei"
        ? Array.isArray(raw) ? (raw as { index?: unknown; score?: unknown }[]) : undefined
        : (raw as { results?: { index?: unknown; relevance_score?: unknown }[] } | null)?.results
          ?.map((row) => ({ index: row.index, score: row.relevance_score }))
      reported = response.ok && protocol === "openai" ? parseJinaUsage(raw) : undefined
      if (!response.ok || rowsOf === undefined) {
        const detail = (raw as { error?: unknown; detail?: unknown; message?: unknown } | null)
        const message = [detail?.error, detail?.detail, detail?.message].find((value) => typeof value === "string")
        throw new Error(`${provider} rerank failed (${String(response.status)}): ${typeof message === "string" ? message : "unknown"}`)
      }
      const seen = new Set<number>()
      const ranked = rowsOf.map((row) => {
        const candidate = typeof row.index === "number" ? batch[row.index] : undefined
        if (candidate === undefined || seen.has(row.index as number)) throw new Error(`${provider} rerank returned an out-of-range or repeated index`)
        if (typeof row.score !== "number" || !Number.isFinite(row.score)) throw new Error(`${provider} rerank returned a result without a numeric score`)
        seen.add(row.index as number)
        return { index: candidate.index, score: row.score }
      })
      ok = true
      return ranked
    } catch (error) {
      failure = error
      throw error
    } finally {
      const billed = accepted || abandonedAfterSend(sent, scope.signal)
      scope.dispose()
      if (recorder !== undefined && sent) {
        const chars = query.length + batch.reduce((sum, candidate) => sum + candidate.text.length, 0)
        const recorded: ProviderCall = {
          stage: resolveProviderStage("rerank"),
          provider: providerName,
          model,
          totalTokens: !billed ? undefined : (reported?.totalTokens ?? estimateTokensFromChars(chars)),
          estimated: billed && reported === undefined,
          outcome: ok ? "ok" : "error",
          latencyMs: elapsedMs(started),
          ...unbilledMark({ charged: billed, status, error: failure }),
        }
        safeRecord(recorder, recorded)
        rows.push(recorded)
      }
    }
  }

  return {
    model: `${provider}:${model}`,
    async rerank(query, candidates, topN, callerSignal) {
      throwIfAborted(callerSignal)
      if (candidates.length === 0) return []
      const limit = Math.min(topN, candidates.length)
      const size = batchLimit ?? candidates.length
      const batches: RerankCandidate[][] = []
      for (let start = 0; start < candidates.length; start += size) batches.push(candidates.slice(start, start + size))
      // One reservation for the whole pool, before any batch is sent. With per-batch reservations an account near its
      // limit would pay for the first batch and have the second refused. If it does not fit, a 429 `quota_exceeded` is
      // thrown and nothing is sent. On settlement the lines of all batches are handed back together.
      const admission = await admitProviderCall(recorder, () => rerankEstimate(providerName, model, query, candidates))
      // One failed batch fails the whole rerank (the caller falls back to fusion order or the fallback reranker): the
      // other batches are cancelled, and those already sent are recorded as sent without a response.
      const siblings = new AbortController()
      const signal = callerSignal === undefined ? siblings.signal : AbortSignal.any([callerSignal, siblings.signal])
      const rows: ProviderCall[] = []
      let firstFailure: { readonly error: unknown } | undefined
      try {
        // Cross-encoder scores are computed pair by pair, so scores from separate batches remain comparable. Without a
        // limit this is a single request.
        const settled = await Promise.allSettled(batches.map((batch) =>
          scoreBatch(query, batch, Math.min(limit, batch.length), signal, rows).catch((error: unknown) => {
            // Report the error of the first batch that really failed, not of a sibling it cancelled.
            firstFailure ??= { error }
            // A batch that failed at the connection stage does not cancel the others: they most likely cannot connect
            // either and settle quickly, while cancelling would record them as sent without a response.
            if (!neverSent(error)) siblings.abort()
            throw error
          })))
        const scored: { readonly index: number; readonly score: number }[] = []
        if (firstFailure !== undefined) throw firstFailure.error
        for (const result of settled) if (result.status === "fulfilled") scored.push(...result.value)
        // TEI takes no top_n and returns everything. Both protocols are sorted by score before truncation; the upstream
        // order is not trusted.
        return scored.toSorted((left, right) => right.score - left.score).slice(0, limit)
      } finally {
        // Without a ledger there are no lines at all; with one, no batch sent (cancelled beforehand) counts as not
        // sent.
        admission.release(rows.length > 0 || recorder === undefined ? rows : [CALL_NOT_SENT])
      }
    },
  }
}

/** How long to wait for the primary reranker before switching to the fallback; well beyond its normal latency tail. */
export const DEFAULT_RERANK_FAILOVER_AFTER_MS = 1_500

/**
 * Asks the fallback when the primary reranker fails or has not answered within `afterMs`.
 *
 * A rerank failure is caught in `recall-selection.ts`: the result falls back to fusion order, the relevance floor does
 * not apply and `partial: true` is set. The primary's own timeout is 30 seconds, longer than the 5-second search
 * deadline, so a hanging primary fails the request only at the deadline. With a fallback both cases become a slightly
 * later result ranked by another model.
 *
 * With another model the scores and ranks differ from the usual (see `createDashscopeReranker`), so every switch is
 * logged, and `model` names both so the configuration is visible in traces. A caller cancellation is not a primary
 * failure and does not switch.
 */
export function createFailoverReranker(
  primary: Reranker,
  fallback: Reranker,
  options: { readonly afterMs?: number; readonly onFailover?: (reason: "error" | "slow") => void } = {},
): Reranker {
  const afterMs = options.afterMs ?? DEFAULT_RERANK_FAILOVER_AFTER_MS
  return {
    model: `${primary.model}+${fallback.model}`,
    async rerank(query, candidates, topN, callerSignal) {
      throwIfAborted(callerSignal)
      const scope = composeAbortSignal(callerSignal, afterMs)
      let reason: "error" | "slow" = "error"
      try {
        return await primary.rerank(query, candidates, topN, scope.signal)
      } catch (error) {
        throwIfAborted(callerSignal)
        // A refused quota is not a primary failure: another model draws on the same quota, so there is no switch
        // (`developer-api/model-budget.ts`).
        if (isSpendRefused(error)) throw error
        reason = scope.signal.aborted ? "slow" : "error"
      } finally {
        scope.dispose()
      }
      options.onFailover?.(reason)
      return fallback.rerank(query, candidates, topN, callerSignal)
    },
  }
}

// Cohere rerank is retired for compliance reasons (like embedding, see adapters/embedding.ts).
//
// This must throw rather than fall back to noop, which would silently remove rerank in production. The cost of losing
// rerank is described in recall-funnel.ts: the relevance floor stops working and the abstain decision is left entirely
// to the answer model.
const COHERE_RETIRED_RERANK_MESSAGE =
  "MIRABASE_RERANK=cohere has been removed: Cohere's regional and personal-data terms do not allow this product to keep using it. "
  + "use MIRABASE_RERANK=jina (needs JINA_API_KEY), or set MIRABASE_RERANK=none to turn reranking off"

// `MIRABASE_RERANK_MODEL` used to select the Cohere model, and existing deployments may still pin one (such as
// `rerank-multilingual-v3.0`). Passed to Jina unchanged it would give a 4xx on every query.
//
// A rerank failure is caught, logged once and keeps the RRF order (recall-selection.ts), so this would not be a visible
// failure: rerank would silently stop, `rerankApplied` would always be false and the relevance floor would never apply.
// So these values are rejected at startup.
const COHERE_RERANK_MODEL_PINS = new Set(["rerank-multilingual-v3.0", "rerank-english-v3.0", "rerank-v3.5"])

export function createRerankerFromEnv(env: EnvMap = process.env, telemetry: RerankerTelemetryOptions = {}): Reranker {
  const size = parallelRerankBatch(env)
  const reranker = createConfiguredReranker(env, telemetry)
  return size === undefined ? reranker : withParallelRerankBatches(reranker, size)
}

/**
 * `MIRABASE_RERANK_PARALLEL_BATCH`: split a rerank pool into requests of at most this many
 * candidates sent at once, so a 60-to-120-candidate context pool costs about one small request instead of one large one.
 * An integer from 2 to 1000; anything else fails at startup.
 *
 * Unset by default on purpose: a listwise reranker (one that reads every candidate of a request together, as recent Jina
 * models do) can score a candidate differently next to other candidates, so batching can change order and which hits
 * pass the relevance floor. Turn it on only after an A/B with the real reranker.
 */
export function parallelRerankBatch(env: EnvMap): number | undefined {
  const raw = env["MIRABASE_RERANK_PARALLEL_BATCH"]?.trim()
  if (raw === undefined || raw === "") return undefined
  const parsed = Number(raw)
  if (!Number.isInteger(parsed) || parsed < 2 || parsed > 1000) {
    throw new Error(`MIRABASE_RERANK_PARALLEL_BATCH=${raw} is invalid; use an integer from 2 to 1000`)
  }
  return parsed
}

/**
 * Sends the pool in batches of `size` concurrently and merges the scored results, highest first, cut to `topN`. A batch
 * that fails fails the whole rerank, as with one request (the caller falls back to fusion order). When the inner
 * reranker returns no scores (the noop reranker), batching has nothing to merge by, so the pool goes in one call.
 */
export function withParallelRerankBatches(inner: Reranker, size: number): Reranker {
  return {
    model: inner.model,
    async rerank(query, candidates, topN, signal) {
      if (candidates.length <= size) return inner.rerank(query, candidates, topN, signal)
      const batches: RerankCandidate[][] = []
      for (let start = 0; start < candidates.length; start += size) batches.push(candidates.slice(start, start + size))
      const results = await Promise.all(batches.map((batch) => inner.rerank(query, batch, batch.length, signal)))
      const merged = results.flat()
      if (merged.some((result) => result.score === undefined)) return inner.rerank(query, candidates, topN, signal)
      return merged.toSorted((left, right) => (right.score ?? 0) - (left.score ?? 0)).slice(0, Math.min(topN, candidates.length))
    },
  }
}

function createConfiguredReranker(env: EnvMap, telemetry: RerankerTelemetryOptions): Reranker {
  const mode = env["MIRABASE_RERANK"]?.trim().toLowerCase() ?? "auto"
  const jinaKey = env["JINA_API_KEY"]?.trim()
  const model = env["MIRABASE_RERANK_MODEL"]?.trim()
  if (model !== undefined && COHERE_RERANK_MODEL_PINS.has(model.toLowerCase())) {
    throw new Error(
      `MIRABASE_RERANK_MODEL=${model} is a removed Cohere model. This variable now pins the reranker's own model; `
        + "passed through to Jina it would fail every query with a 4xx, and rerank failures are caught, so reranking would silently stop working. "
        + "set a Jina model (default jina-reranker-v3.5) or leave it unset",
    )
  }
  // `MIRABASE_RERANK_URL`: full URL of the primary reranker. Unset uses each provider's default (`JINA_RERANK_URL` for
  // Jina).
  const rawUrl = env["MIRABASE_RERANK_URL"]?.trim()
  const url = rawUrl === undefined || rawUrl === "" ? undefined : assertRerankUrl(rawUrl, "MIRABASE_RERANK_URL")
  const jina = (apiKey: string, pinned: string | undefined, at: string | undefined): Reranker =>
    createJinaReranker(apiKey, pinned === undefined || pinned === "" ? JINA_RERANK_MODEL : pinned, telemetry, at ?? JINA_RERANK_URL)
  const dashscopeKey = env["DASHSCOPE_API_KEY"]?.trim()
  const dashscopeBase = env["DASHSCOPE_NATIVE_BASE_URL"]?.trim()
  const dashscope = (apiKey: string, pinned: string | undefined, at: string | undefined): Reranker => createDashscopeReranker(
    apiKey, pinned === undefined || pinned === "" ? DASHSCOPE_RERANK_MODEL : pinned,
    dashscopeBase === undefined || dashscopeBase === "" ? DASHSCOPE_RERANK_BASE_URL : dashscopeBase, telemetry, at,
  )
  // The two self-hosted protocols: the URL is required and the key optional (local services usually do not check it).
  // Candidates per request: `tei` defaults to 32 (its default limit) and `openai` sends everything at once;
  // `<PREFIX>_BATCH_LIMIT` overrides it.
  const http = (
    protocol: "openai" | "tei", variablePrefix: string, at: string | undefined, pinned: string | undefined,
  ): Reranker => {
    if (at === undefined) throw new Error(`${variablePrefix}=${protocol} but ${variablePrefix}_URL is missing`)
    const apiKey = env[`${variablePrefix}_API_KEY`]?.trim()
    const batchLimit = rerankBatchLimit(env, `${variablePrefix}_BATCH_LIMIT`, protocol === "tei" ? TEI_RERANK_BATCH_LIMIT : undefined)
    return createHttpReranker({
      url: at, protocol, model: pinned === undefined || pinned === "" ? protocol : pinned, telemetry,
      ...(apiKey === undefined || apiKey === "" ? {} : { apiKey }),
      ...(batchLimit === undefined ? {} : { batchLimit }),
    })
  }
  // Fallback reranker (`MIRABASE_RERANK_FALLBACK`): unset means no fallback.
  const withFallback = (primary: Reranker): Reranker => {
    const fallbackMode = env["MIRABASE_RERANK_FALLBACK"]?.trim().toLowerCase() ?? ""
    if (fallbackMode === "" || fallbackMode === "none") return primary
    const fallbackModel = env["MIRABASE_RERANK_FALLBACK_MODEL"]?.trim()
    const rawFallbackUrl = env["MIRABASE_RERANK_FALLBACK_URL"]?.trim()
    const fallbackUrl = rawFallbackUrl === undefined || rawFallbackUrl === "" ? undefined : assertRerankUrl(rawFallbackUrl, "MIRABASE_RERANK_FALLBACK_URL")
    const rawAfter = env["MIRABASE_RERANK_FAILOVER_AFTER_MS"]?.trim()
    const afterMs = rawAfter === undefined || rawAfter === "" ? DEFAULT_RERANK_FAILOVER_AFTER_MS : Number(rawAfter)
    if (!Number.isInteger(afterMs) || afterMs < 100 || afterMs > RERANK_TIMEOUT_MS) {
      throw new Error(`MIRABASE_RERANK_FAILOVER_AFTER_MS=${String(rawAfter)} is invalid; expected an integer from 100 to ${String(RERANK_TIMEOUT_MS)} (milliseconds)`)
    }
    let fallback: Reranker
    if (fallbackMode === "dashscope") {
      if (dashscopeKey === undefined || dashscopeKey === "") throw new Error("MIRABASE_RERANK_FALLBACK=dashscope but DASHSCOPE_API_KEY is missing")
      fallback = dashscope(dashscopeKey, fallbackModel, fallbackUrl)
    } else if (fallbackMode === "jina") {
      if (jinaKey === undefined || jinaKey === "") throw new Error("MIRABASE_RERANK_FALLBACK=jina but JINA_API_KEY is missing")
      fallback = jina(jinaKey, fallbackModel, fallbackUrl)
    } else if (fallbackMode === "openai" || fallbackMode === "tei") {
      fallback = http(fallbackMode, "MIRABASE_RERANK_FALLBACK", fallbackUrl, fallbackModel)
    } else {
      const plugin = providerRegistries.rerank.create(fallbackMode, { env, ...(telemetry.recorder === undefined ? {} : { recorder: telemetry.recorder }) })
      if (plugin === undefined) throw new Error(`MIRABASE_RERANK_FALLBACK=${fallbackMode} is not recognised; expected dashscope, jina, openai, tei or a registered plugin name (or unset)`)
      fallback = plugin
    }
    if (fallback.model === primary.model) throw new Error("MIRABASE_RERANK_FALLBACK is the same model as the primary reranker; failing over to it would change nothing")
    return createFailoverReranker(primary, fallback, {
      afterMs,
      onFailover: (reason) => log.warn("rerank.failover", { reason, primary: primary.model, fallback: fallback.model }),
    })
  }

  if (mode === "none") return createNoopReranker()
  if (mode === "cohere") throw new Error(COHERE_RETIRED_RERANK_MESSAGE)
  if (mode === "jina") {
    if (jinaKey === undefined || jinaKey === "") throw new Error("MIRABASE_RERANK=jina but JINA_API_KEY is missing")
    return withFallback(jina(jinaKey, model, url))
  }
  if (mode === "dashscope") {
    if (dashscopeKey === undefined || dashscopeKey === "") throw new Error("MIRABASE_RERANK=dashscope but DASHSCOPE_API_KEY is missing")
    return withFallback(dashscope(dashscopeKey, model, url))
  }
  if (mode === "openai" || mode === "tei") return withFallback(http(mode, "MIRABASE_RERANK", url, model))
  if (mode !== "auto") {
    const plugin = providerRegistries.rerank.create(mode, { env, ...(telemetry.recorder === undefined ? {} : { recorder: telemetry.recorder }) })
    if (plugin !== undefined) return withFallback(plugin)
  }
  // auto: Jina when a Jina key is configured, otherwise no rerank. COHERE_API_KEY has no effect here: a deployment with
  // only a leftover key gets noop instead of sending text to a provider that may not be used.
  //
  // An unknown mode still falls back to noop (unlike MIRABASE_EMBEDDING, which throws); only `cohere` is rejected
  // explicitly. Names registered by plugins are checked above; a name not found falls back to noop with a warning, so a
  // typo is at least visible.
  if (mode === "auto" && jinaKey !== undefined && jinaKey !== "") return withFallback(jina(jinaKey, model, url))
  if (mode !== "auto") log.warn("rerank.unknown_provider", { mode, plugin_providers: providerRegistries.rerank.ids().join(",") })
  return createNoopReranker()
}
