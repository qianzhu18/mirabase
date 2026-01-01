import type { AnswerHistoryTurn, LabeledExternalSource, UntrustedPageContext } from "../../adapters/llm.js"
import { ABSTAIN_ANSWER, isAbstainAnswer } from "../../recall/abstain.js"
import { repairUncitedAnswer } from "../../recall/answer-citation-repair.js"
import { createLabeledCitationStream, sanitizeLabeledAnswer } from "../../recall/answer-citations.js"
import { zonedDate, zonedToday, type RecencyIntent } from "../../recall/answer-dates.js"
import { labelExternalSources } from "../../recall/answer-external-sources.js"
import { resolveAnswerOutputLanguage } from "../../recall/answer-output-language.js"
import { createEvidenceGatedDeltas } from "../../recall/evidence-gated-deltas.js"
import type { Engine } from "../../engine.js"
import type { PreviewLimit } from "../../recall/preview-limits.js"
import { mayRecallAccountMemory } from "../../recall/account-memory-scope.js"
import type { AuthContext } from "../../access/auth/index.js"
import { loadAnswerEntryFacts } from "../../processing/answer-entry-facts.js"
import { pendingEntriesOf, revalidateAnswerEvidence, toAnswerContexts } from "./answer-evidence.js"
import { RECENT_ENTRY_PINS } from "./answer-recent-entries.js"
import { RECALL_DEFAULT_DEADLINE_MS, RECALL_DEFAULT_TOP_K, type AnswerFinalData, type AnswerRequest } from "../../contracts/recall-contract.js"
import type { CloudOperationLease } from "./retrieval-concurrency.js"
import { runCloudRetrieval } from "./retrieval-service.js"
import { discardCloudRetrievalTrace, persistCloudAnswerText, persistCloudRetrievalTrace } from "./retrieval-trace.js"

/**
 * One retrieval-and-answer attempt. The route may run a second attempt across all visible Spaces (`runAnswer`), so an
 * attempt only produces final-frame data or an error; the caller decides what to write and which scope fields to add.
 *
 * The order is a security invariant: retrieval (with authorization rehydration), persist the trace, release deltas
 * through the evidence gate, final revalidation, final frame.
 */
export type AnswerAttemptInput = {
  readonly engine: Engine
  readonly auth: AuthContext
  readonly input: AnswerRequest
  /** Share answers retain content-free trace/audit metadata, never answer text. */
  readonly source?: "share"
  readonly previewLimits?: readonly PreviewLimit[]
  readonly libraryIds: readonly string[]
  /**
   * Scope of this retrieval: the request scope by default, `"all"` for the cross-Space fallback. Final revalidation
   * uses the same scope.
   */
  readonly searchedScope?: "all"
  readonly lease: CloudOperationLease
  readonly startedAtMs: number
  readonly traceId: string
  readonly signal: AbortSignal
  /** Current question given to the model, without folded-in history. */
  readonly question: string
  /**
   * Standalone retrieval query: the current question plus, when needed, the previous user question. Never the previous
   * answer.
   */
  readonly retrievalQuery: string
  readonly history?: readonly AnswerHistoryTurn[]
  readonly now: Date
  readonly timeZone: string
  readonly recency: RecencyIntent | undefined
  readonly ephemeralContext: UntrustedPageContext | undefined
  readonly ephemeralTruncation: { readonly original_chars: number; readonly used_chars: number } | undefined
  /** Sink for streamed deltas; undefined means this attempt does not stream. */
  readonly emit: ((text: string) => void) | undefined
  /**
   * Withholds an answer that is only an abstain sentence from the stream, because the caller may retry with a wider
   * scope. The final frame is unaffected.
   */
  readonly holdAbstain: boolean
}

export type AnswerAttemptOutcome =
  | { readonly kind: "final"; readonly data: AnswerFinalData; readonly emitted: boolean }
  | { readonly kind: "error"; readonly code: string; readonly status: number; readonly message: string }

/**
 * Holds back a stream prefix that may be an abstain sentence: releases everything once it stops being a prefix of one,
 * and drops it if the stream ends as one.
 */
export function createAbstainHold(
  emit: (text: string) => void,
  sentences: readonly string[] = [ABSTAIN_ANSWER],
  isAbstain: (text: string) => boolean = isAbstainAnswer,
): { push(text: string): void; end(): void } {
  let held = ""
  let released = false
  return {
    push(text) {
      if (released) {
        emit(text)
        return
      }
      held += text
      if (!sentences.some((sentence) => sentence.startsWith(held.trimStart()))) {
        released = true
        emit(held)
        held = ""
      }
    },
    end() {
      if (!released && held !== "" && !isAbstain(held)) emit(held)
    },
  }
}

function requestInfoOf(now: Date, timeZone: string, recency: RecencyIntent | undefined, limit: number) {
  return {
    today: zonedToday(now, timeZone),
    timeZone,
    ...(recency === undefined ? {} : {
      recency: recency.kind === "newest" ? { kind: "newest" as const, matched: recency.matched, limit } : {
        kind: "window" as const,
        matched: recency.matched,
        limit,
        fromDate: zonedDate(recency.from, timeZone),
        // The window end is exclusive (midnight of the next Monday); the date shown is the day before.
        ...(recency.to === undefined ? {} : { toDate: zonedDate(new Date(recency.to.getTime() - 1), timeZone) }),
      },
    }),
  }
}

export async function runAnswerAttempt(options: AnswerAttemptInput): Promise<AnswerAttemptOutcome> {
  const { engine, auth, input, libraryIds, lease, startedAtMs, traceId, signal } = options
  const { ephemeralContext, ephemeralTruncation } = options
  const truncation = ephemeralTruncation === undefined ? {} : { ephemeral_context_truncated: ephemeralTruncation }
  const preview = options.source === "share" && options.previewLimits !== undefined ? { previewLimits: options.previewLimits } : {}
  const scope = { ...preview, ...(options.searchedScope === undefined ? {} : { searchedScope: options.searchedScope }) }
  // Answer does not accept a client deadline. Retrieval uses the server default budget of recall; the model stage is
  // bounded by the adapter's idle and total limits (`adapters/llm.ts`).
  const deadlineMs = RECALL_DEFAULT_DEADLINE_MS
  const outcome = await runCloudRetrieval({
    engine,
    auth,
    input: { ...input, query: options.retrievalQuery },
    libraryIds,
    deadlineMs,
    deadlineAtMs: startedAtMs + deadlineMs,
    lease,
    startedAtMs,
    traceId,
    signal,
    purpose: "answer",
    ...preview,
    answerQuestion: options.question,
    ...(options.recency === undefined ? {} : { recency: options.recency }),
  })
  signal.throwIfAborted()
  // Persist the trace row before calling the model so every trace_id sent in later frames can be looked up. The stored
  // question is an empty string (redacted); see `persistCloudRetrievalTrace`.
  await persistCloudRetrievalTrace(engine, auth, outcome, "answer")
  const evidenceChanged = async (message: string): Promise<AnswerAttemptOutcome> => {
    if (outcome.accountMemory !== undefined) await discardCloudRetrievalTrace(engine, traceId)
    return { kind: "error", code: "evidence_changed", status: 409, message }
  }
  if (outcome.results.length === 0 && ephemeralContext === undefined) {
    // Empty evidence does not call the model: no user data leaves the process.
    return {
      kind: "final",
      emitted: false,
      data: { status: "abstained", answer: "", reason: "no_evidence", evidence: [], partial: outcome.partial, trace_id: traceId },
    }
  }
  // Entry-level facts (saved time, link-only text) are not in the evidence chunks; load them per entry.
  const entryFacts = await loadAnswerEntryFacts(engine, outcome.results.map((item) => item.entry_id))
  signal.throwIfAborted()
  if ((input.scope?.entry_ids !== undefined || mayRecallAccountMemory(auth, input.profile))
    && (await revalidateAnswerEvidence({ engine, auth, input, evidence: outcome.results, signal, ...scope })).kind === "changed") {
    return evidenceChanged("Evidence changed before generation.")
  }
  const contexts = toAnswerContexts(outcome.results, outcome.attributions, {
    lowConfidence: outcome.lowConfidence,
    entryFacts,
    timeZone: options.timeZone,
  })
  // The citation set of this round is fixed here: library evidence is c1…cL and external material (web results, the
  // current page) continues the numbering. The model may cite external labels, but they are not in the contract's
  // evidence and the client cannot resolve them, so they are hidden from the answer text.
  const externalSources: readonly LabeledExternalSource[] = labelExternalSources(ephemeralContext, contexts.length + 1)
  const citationLabels = {
    known: new Set([...outcome.results.map((item) => item.citation_id), ...externalSources.map((source) => source.label)]),
    hidden: new Set(externalSources.map((source) => source.label)),
  }
  // The output language affects generation only; retrieval already ran with `retrievalQuery`.
  const outputLanguage = resolveAnswerOutputLanguage(input.output_language)
  const providerOptions = {
    citationMode: "labeled",
    externalSources,
    ...(outputLanguage === undefined ? {} : { outputLanguage }),
    requestInfo: requestInfoOf(
      options.now,
      options.timeZone,
      options.recency,
      Math.min(RECENT_ENTRY_PINS, input.top_k ?? RECALL_DEFAULT_TOP_K),
    ),
  } as const
  // Evidence can be deleted or revoked while the model runs: deltas pass the gate and leave only after revalidation.
  // Once evidence has changed, generation stops and nothing more is sent.
  const generation = new AbortController()
  const stopGeneration = (): void => generation.abort(signal.reason)
  signal.addEventListener("abort", stopGeneration, { once: true })
  let emitted = false
  const emit = options.emit
  const gate = createEvidenceGatedDeltas({
    emit: (chunk) => {
      emitted = true
      emit?.(chunk)
    },
    verify: async () =>
      (await revalidateAnswerEvidence({ engine, auth, input, evidence: outcome.results, signal, ...scope })).kind === "current",
    onRevoked: () => generation.abort(new DOMException("evidence changed during generation", "AbortError")),
  })
  // Deltas pass citation sanitizing (same rules as the final frame), then the abstain hold, then the gate.
  const hold = options.holdAbstain ? createAbstainHold((chunk) => gate.push(chunk)) : undefined
  const citationStream = createLabeledCitationStream(citationLabels, (chunk) =>
    hold === undefined ? gate.push(chunk) : hold.push(chunk))
  let result: Awaited<ReturnType<typeof engine.answerer.generateAnswer>>
  try {
    result = await engine.answerer.generateAnswer(
      options.question,
      contexts,
      emit === undefined ? undefined : (chunk) => citationStream.push(chunk),
      options.history,
      ephemeralContext,
      generation.signal,
      providerOptions,
    )
    citationStream.end()
    hold?.end()
  } catch (error) {
    await gate.settle()
    if (gate.revoked && !signal.aborted) return evidenceChanged("Evidence changed during generation.")
    throw error
  } finally {
    signal.removeEventListener("abort", stopGeneration)
  }
  await gate.settle()
  signal.throwIfAborted()
  if (gate.revoked) return evidenceChanged("Evidence changed during generation.")
  if (result.kind === "not_configured") return { kind: "error", code: "answer_unavailable", status: 503, message: "Answer model is unavailable." }
  // `reason` holds adapter and upstream detail and stays out of the public stream; diagnose through server logs and
  // trace_id.
  if (result.kind === "failed") return { kind: "error", code: "model_failed", status: 502, message: "Answer model failed." }
  // A citation label is the identity of its evidence: an unknown [cN], a bare [1] or `【1】` must not reach the client.
  // The final text is authoritative.
  const firstPass = sanitizeLabeledAnswer(result.answer, citationLabels)
  // An answer without citations must not be reported as answered: repair it once (`answer-citation-repair.ts`).
  // A provider can finish without streaming. In that case no delta gate has
  // run, so revalidate before sending captured account context a second time.
  const repair = await repairUncitedAnswer({
    draft: result.answer,
    sanitized: firstPass,
    labels: citationLabels,
    beforeRepair: async () => !((input.scope?.entry_ids !== undefined || mayRecallAccountMemory(auth, input.profile))
      && (await revalidateAnswerEvidence({ engine, auth, input, evidence: outcome.results, signal, ...scope })).kind === "changed"),
    regenerate: (draft) => engine.answerer.generateAnswer(
      options.question,
      contexts,
      undefined,
      options.history,
      ephemeralContext,
      signal,
      { ...providerOptions, repairDraft: draft },
    ),
    signal,
    traceId,
  })
  if (repair.kind === "evidence_changed") return evidenceChanged("Evidence changed before citation repair.")
  // `/v1` does not pass `onRepairFailure`, so a failed repair answers with the draft as before.
  if (repair.kind === "repair_failed") throw new Error("citation repair reported a failure /v1 did not ask for")
  const { sanitized, uncited } = repair
  // Final revalidation: buffered deltas and the final frame leave only after it passes.
  const revalidated = await revalidateAnswerEvidence({ engine, auth, input, evidence: outcome.results, signal, ...scope })
  if (revalidated.kind === "changed") {
    return evidenceChanged("Evidence changed during generation.")
  }
  const answer = sanitized.text
  // Optional final-frame field: entries whose text is not available yet.
  const pending = pendingEntriesOf(revalidated.evidence, entryFacts)
  const common = {
    evidence: [...revalidated.evidence],
    partial: outcome.partial,
    trace_id: traceId,
    ...(pending.length === 0 ? {} : { pending_entries: pending }),
    ...truncation,
  }
  if (uncited) {
    gate.flush()
    return { kind: "final", emitted, data: { status: "abstained", answer: "", reason: "insufficient_evidence", ...common } }
  }
  // Abstain only when the whole answer is an abstain sentence; a partial answer counts as answered.
  if (isAbstainAnswer(answer)) {
    gate.flush()
    return { kind: "final", emitted, data: { status: "abstained", answer: "", reason: "model_abstained", ...common } }
  }
  if (options.source !== "share") {
    await persistCloudAnswerText(engine, traceId, answer,
      outcome.accountMemory === undefined ? undefined : { auth, ...outcome.accountMemory })
  }
  if ((input.scope?.entry_ids !== undefined || outcome.accountMemory !== undefined)
    && (await revalidateAnswerEvidence({ engine, auth, input, evidence: outcome.results, signal, ...scope })).kind === "changed") {
    return evidenceChanged("Evidence changed before answer completed.")
  }
  gate.flush()
  return { kind: "final", emitted, data: { status: "answered", answer, ...common } }
}
