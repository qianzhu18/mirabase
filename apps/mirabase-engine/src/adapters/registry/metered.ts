import { AsyncLocalStorage } from "node:async_hooks"

import { isSpendRefused } from "../../processing-contracts/balance-insufficient.js"
import type { WebSearchProvider } from "../../recall/websearch.js"
import {
  admitProviderCall,
  CALL_NOT_SENT,
  elapsedMs,
  neverSent,
  estimateTokensFromChars,
  resolveProviderStage,
  safeRecord,
  type ProviderAdmissionOptions,
  type ProviderCall,
  type ProviderCallEstimate,
  type ProviderCallRecorder,
} from "../../observability/provider-calls.js"
import type { Embedder } from "../embedding.js"
import type { AnswerProvider, EventClassifier, FactExtractor } from "../llm.js"
import { MAX_OUTPUT_TOKENS } from "../llm-protocol.js"
import type { Reranker } from "../rerank.js"

/**
 * Plugin calls go through the free plan's monthly model quota by the same rules as built-in adapters, which reserve
 * with `admitProviderCall` before every external request and release the reservation after recording (`safeRecord`).
 * Without this, a self-hosted developer API deployment with a plugin and instant sign-up would have no effective model
 * quota.
 *
 * Each plugin call is wrapped: usage is estimated from the input and reserved first, and `ModelQuotaExceededError` is
 * thrown when it does not fit (the same 429 as built-in adapters). If the plugin recorded nothing itself, one line is
 * recorded from the estimate (`estimated: true`, provider `other`, priced by `FALLBACK_PRICES` when not in the price
 * list); recorded calls are not duplicated. The reservation is released last. The quota reads this same ledger, so
 * plugins that do not record still count toward usage.
 *
 * Whether the plugin recorded the call itself is tracked through the ledger handed to the plugin factory
 * (`pluginRecorder`), which marks the call in the async context. A line recorded outside the call (for example after
 * batching) is not recognized, so an extra estimated line is recorded: this can overcount but never undercount.
 */

const pluginCall = new AsyncLocalStorage<{ readonly calls: ProviderCall[] }>()

/**
 * Ledger handed to the plugin factory: `record` is forwarded and marks the call in progress as recorded by the plugin.
 * It has no `admit`: the wrapper reserves, and a second reservation by the plugin would count the same call twice.
 */
export function pluginRecorder(recorder: ProviderCallRecorder): ProviderCallRecorder {
  return {
    record(call) {
      pluginCall.getStore()?.calls.push(call)
      recorder.record(call)
    },
  }
}

export type PluginMeterOptions<R> = ProviderAdmissionOptions & {
  /**
   * When the call succeeds and the plugin recorded nothing, rewrites the estimate from what it actually returned:
   * generation output is estimated from the returned text, not from the request cap `MAX_OUTPUT_TOKENS`. Defaults to
   * the reserved estimate.
   */
  readonly actual?: (result: R, estimate: ProviderCallEstimate) => ProviderCallEstimate
  /**
   * A cheaper estimate used when no reservation estimate was computed (unmetered tenant) but the ledger line needs
   * usage (transcription: read only the duration declared in the container, without decoding the audio track). Defaults
   * to `estimate`.
   */
  readonly ledgerEstimate?: () => ProviderCallEstimate | Promise<ProviderCallEstimate>
}

/**
 * One plugin call: reserve, call, record an estimated line if the plugin recorded none, release. The estimate is
 * computed at most once and only when needed: at reservation for metered tenants, and for unmetered tenants only when a
 * ledger line must be added, using the cheaper `ledgerEstimate`. On release, the lines recorded for this call (by the
 * plugin, or the added one) are passed to `release` unchanged.
 *
 * What is recorded when the plugin recorded nothing:
 * - Success: the estimate, with generation output replaced by the size of the returned text (`actual`).
 * - A connection-stage error (`neverSent`: the request was not sent): nothing is recorded and the reservation is not
 *   charged.
 * - Any other failure: whether the provider received the request is unknown, so one line is recorded from the reserved
 *   estimate, as built-in adapters do for a request sent without a response.
 */
export async function meterPluginCall<R>(
  recorder: ProviderCallRecorder | undefined,
  estimate: () => ProviderCallEstimate | Promise<ProviderCallEstimate>,
  run: () => Promise<R>,
  options?: PluginMeterOptions<R>,
): Promise<R> {
  if (recorder === undefined) return run()
  let estimated: Promise<ProviderCallEstimate> | undefined
  const once = (): Promise<ProviderCallEstimate> => (estimated ??= Promise.resolve(estimate()))
  const admission = await admitProviderCall(recorder, once, options?.ttlSeconds === undefined ? undefined : { ttlSeconds: options.ttlSeconds })
  const state: { readonly calls: ProviderCall[] } = { calls: [] }
  const started = performance.now()
  let finished: { readonly result: R } | undefined
  let failure: unknown
  try {
    const result = await pluginCall.run(state, run)
    finished = { result }
    return result
  } catch (error) {
    failure = error
    throw error
  } finally {
    let notSent = false
    try {
      if (state.calls.length === 0) {
        if (finished === undefined && neverSent(failure)) {
          notSent = true
        } else {
          // Reuse the estimate computed at reservation; otherwise (unmetered) use the cheaper one.
          const basis = await (estimated ?? (estimated = Promise.resolve((options?.ledgerEstimate ?? estimate)())))
          const usage = finished !== undefined && options?.actual !== undefined ? options.actual(finished.result, basis) : basis
          const { perRequest: _perRequest, ...fields } = usage
          const call: ProviderCall = { ...fields, estimated: true, outcome: finished === undefined ? "error" : "ok", latencyMs: elapsedMs(started) }
          safeRecord(recorder, call)
          state.calls.push(call)
        }
      }
    } catch {
      // Failing to estimate usage (for example a failed duration probe) is not the call's fault: the ledger line is
      // skipped and the reservation is still released.
    } finally {
      admission.release(notSent ? [CALL_NOT_SENT] : state.calls)
    }
  }
}

/**
 * Model name of a plugin in the ledger. Embedders and rerankers use the label they report; the others use the
 * registered plugin name.
 */
export function pluginModel(id: string): string {
  return `plugin:${id}`
}

const charsOf = (value: unknown): number => {
  if (typeof value === "string") return value.length
  if (value === undefined || value === null) return 0
  return JSON.stringify(value)?.length ?? 0
}

export function meteredEmbedder(embedder: Embedder, recorder: ProviderCallRecorder): Embedder {
  return {
    model: embedder.model,
    ...(embedder.dimensions === undefined ? {} : { dimensions: embedder.dimensions }),
    embed: (texts, kind, signal) => meterPluginCall(recorder, () => ({
      stage: resolveProviderStage(kind === "query" ? "embed_query" : "embed_index"),
      provider: "other",
      model: embedder.model,
      inputTokens: estimateTokensFromChars(texts.reduce((sum, text) => sum + text.length, 0)),
    }), () => embedder.embed(texts, kind, signal)),
  }
}

export function meteredReranker(reranker: Reranker, recorder: ProviderCallRecorder): Reranker {
  return {
    model: reranker.model,
    rerank: (query, candidates, topN, signal) => meterPluginCall(recorder, () => ({
      stage: resolveProviderStage("rerank"),
      provider: "other",
      model: reranker.model,
      // Same estimate as the built-in reranker (`rerankEstimate` in `rerank.ts`): every candidate is sent together with
      // the query.
      totalTokens: estimateTokensFromChars(query.length * candidates.length + candidates.reduce((sum, candidate) => sum + candidate.text.length, 0)),
    }), () => reranker.rerank(query, candidates, topN, signal)),
  }
}

/**
 * Generation plugins: input is estimated from the text sent, and output is reserved at the per-request cap of built-in
 * endpoints (`MAX_OUTPUT_TOKENS`). Recording does not use the cap: when the call succeeds and the plugin recorded
 * nothing, output is estimated from the returned text (`generated`).
 */
const generation = (stage: "answer" | "distill" | "classify", model: string, chars: number): ProviderCallEstimate => ({
  stage: resolveProviderStage(stage),
  provider: "other",
  model,
  inputTokens: estimateTokensFromChars(chars),
  outputTokens: MAX_OUTPUT_TOKENS,
})

const generated = <R>(result: R, estimate: ProviderCallEstimate): ProviderCallEstimate =>
  ({ ...estimate, outputTokens: Math.min(estimate.outputTokens ?? MAX_OUTPUT_TOKENS, estimateTokensFromChars(charsOf(result))) })

export function meteredAnswerProvider(provider: AnswerProvider, recorder: ProviderCallRecorder, id: string): AnswerProvider {
  return {
    ...(provider.configured === undefined ? {} : { configured: provider.configured }),
    generateAnswer: (question, contexts, onDelta, history, page, signal, options) => meterPluginCall(
      recorder,
      () => generation("answer", pluginModel(id), charsOf(question) + charsOf(contexts) + charsOf(history) + charsOf(page)),
      () => provider.generateAnswer(question, contexts, onDelta, history, page, signal, options),
      { actual: generated },
    ),
  }
}

export function meteredFactExtractor(extractor: FactExtractor, recorder: ProviderCallRecorder, id: string): FactExtractor {
  return {
    ...(extractor.configured === undefined ? {} : { configured: extractor.configured }),
    extractFacts: (userPrompt, signal, systemPrompt) => meterPluginCall(
      recorder,
      () => generation("distill", pluginModel(id), charsOf(userPrompt) + charsOf(systemPrompt)),
      () => extractor.extractFacts(userPrompt, signal, systemPrompt),
      { actual: generated },
    ),
  }
}

export function meteredEventClassifier(classifier: EventClassifier, recorder: ProviderCallRecorder, id: string): EventClassifier {
  return {
    ...(classifier.configured === undefined ? {} : { configured: classifier.configured }),
    classifyEvents: (userPrompt, signal) => meterPluginCall(
      recorder,
      () => generation("classify", pluginModel(id), charsOf(userPrompt)),
      () => classifier.classifyEvents(userPrompt, signal),
      { actual: generated },
    ),
  }
}

/**
 * Web search is counted per call like the built-in TinyFish (`units: 1`). When the quota is used up it also skips the
 * search and returns empty (`recall/websearch.ts`): web search is supplementary and must not fail the whole answer.
 */
export function meteredWebSearch(provider: WebSearchProvider, recorder: ProviderCallRecorder, id: string): WebSearchProvider {
  return {
    search: (query) => meterPluginCall(
      recorder,
      () => ({ stage: resolveProviderStage("web_search"), provider: "other", model: pluginModel(id), units: 1, unit: "calls" }),
      () => provider.search(query),
    ).catch((error: unknown) => {
      if (isSpendRefused(error)) return []
      throw error
    }),
  }
}
