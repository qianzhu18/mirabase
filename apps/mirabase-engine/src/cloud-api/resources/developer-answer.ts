import type { AnswerContext } from "../../adapters/llm.js"
import type { Engine } from "../../engine.js"
import { EngineError } from "../../engine-error.js"
import { newId } from "../../ids.js"
import { log } from "../../observability/logger.js"
import { ABSTAIN_ANSWER, DEVELOPER_ABSTAIN_SENTINEL, isDeveloperAbstainAnswer, withoutDeveloperAbstain } from "../../recall/abstain.js"
import { repairUncitedAnswer } from "../../recall/answer-citation-repair.js"
import { clampAnswerHistory, createLabeledCitationStream, sanitizeLabeledAnswer } from "../../recall/answer-citations.js"
import { createEvidenceGatedDeltas } from "../../recall/evidence-gated-deltas.js"
import { createAbstainHold } from "./answer-attempt.js"
import { resolveAnswerTimezone, zonedDate, zonedDateTime, zonedToday } from "../../recall/answer-dates.js"
import { standaloneRetrievalQuery } from "../../recall/answer-history.js"
import { resolveAnswerOutputLanguage } from "../../recall/answer-output-language.js"
import { contextTierDeadlineMs, DEFAULT_CONTEXT_BUDGET_TOKENS } from "../../recall/context-router/plan.js"
import { routeContext, type ContextRouteResult } from "../../recall/context-router/route-context.js"
import { annotateRelativeDates, firstTurnTime } from "../../recall/relative-dates.js"
import { answerMasksSecrets, answerValueHistoryEnabled, directiveMode, standingContextEnabled, timeAnchorsEnabled } from "../../memory/capability-switches.js"
import { FORGET_NOTE, STANDING_RULES_NOTE } from "../../adapters/llm.js"
import { maskedEvidenceText } from "../evidence-masking.js"
import { resolveRetrievalKnobs, type RetrievalKnobs } from "../../recall/retrieval-profiles.js"
import { planEvidenceRead } from "../../recall/evidence-read.js"
import { answerBudgetTokens, answerDeadlineMs, developerAnswerPrompt, memoryEvidenceEnabled } from "../../developer-api/config.js"
import type { RoutedContext, RoutedItem } from "../../recall/context-router/assemble.js"
import type { AuthContext } from "../../access/auth/index.js"
import { retrievalNarrowing } from "../../entries/entry-metadata.js"
import { keyMetadataScope } from "../key-metadata-scope.js"
import { recheckApiKey } from "../../access/tenant-scope.js"
import { readNotSearchableAt, type NotSearchableAt } from "../as-of.js"
import { readConfirmedFactMemories } from "../memory-view.js"
import { readContextKnowledgeFacts } from "../knowledge-view.js"
import { contextKnowledgeEnabled, type KnowledgeFactReader } from "../../recall/context-router/knowledge-facts.js"
import { retrievalMoment, retrievalReferenceTime, type ANSWER_ABSTAIN_REASONS, type DeveloperAnswerCitation, type DeveloperAnswerEvidence, type DeveloperAnswerRequest } from "./developer-retrieval-contract.js"
import { MAX_QUERY_CHARS } from "../../contracts/recall-contract.js"
import type { CloudOperationLease } from "./retrieval-concurrency.js"
import { RETRIEVAL_DEADLINE_EXCEEDED, retrievalDeadlineError, runBeforeRetrievalDeadline } from "../../recall/retrieval-deadline.js"
import { discardCloudRetrievalTrace, persistCloudAnswerText, persistContextTrace } from "./retrieval-trace.js"
import { hostedPorts } from "../../hosted-seam/ports.js"
import { answerSentences, createExplainRecorder, type ExplainRecorder, type HitExplain } from "../../recall/retrieval-explain.js"

/**
 * `POST /v2/retrieval/answer`: `routeContext` selects the evidence and the model answers from it with `[cN]` citations;
 * no separate retrieval runs.
 *
 * Security order: route (authorization rehydration), persist the trace, `finalCheck` + `recheckApiKey` (before the
 * model, so content revoked by then does not leave the process), generate (one controlled repair when there are no
 * citations, rechecked first), `finalCheck` + `recheckApiKey` again (evidence deleted during generation gives 409, a
 * revoked key 401, and the trace is deleted), write the answer, respond. The model is called at most twice. Logs hold
 * only the trace id, entry count and status, never the question or answer.
 */

/** The route parses the output again with `DeveloperAnswerResponseSchema`. */
export type DeveloperAnswer = {
  readonly status: "answered" | "abstained"
  readonly answer: string
  readonly reason?: (typeof ANSWER_ABSTAIN_REASONS)[number]
  readonly citations: readonly DeveloperAnswerCitation[]
  /** Present only with `include: ["evidence"]`: every entry the model read, without text. */
  readonly evidence?: readonly DeveloperAnswerEvidence[]
  /** Present only when the request gave `as_of` (`RetrievalAsOfSchema`). */
  readonly as_of?: { readonly time: string; readonly not_searchable: NotSearchableAt }
  readonly evidence_count: number
  readonly pack_id: string
  readonly partial: boolean
  readonly route: RoutedContext["route"]
  /** Present only with `explain: true`: the retrieval summary and the citations of each answer sentence. */
  readonly explain?: ReturnType<ExplainRecorder["summary"]> & { readonly sentences: readonly { readonly text: string; readonly citation_ids: readonly string[] }[] }
}

/**
 * This deployment has no answer model. Retrying does not help, so the envelope is marked non-retryable; the caller
 * should build a context pack and run its own model. A transient model failure is a different code (502
 * `model_failed`).
 */
export function answerNotConfigured(): EngineError {
  return new EngineError("answer_not_configured", 503, "This deployment has no answer model. Build the context and run your own model.", undefined, false)
}

function modelFailed(): EngineError {
  return new EngineError("model_failed", 502, "Answer model failed.")
}

/**
 * Times of one piece of evidence, written for the model in the answer's time zone. Saved time is when this version was
 * written; event time is the source's own time (`occurred_at`), falling back to the date stated in the content
 * (`stated_date`).
 */
function evidenceTimes(item: RoutedItem, timeZone: string, anchors: boolean): Pick<AnswerContext, "savedAt" | "occurredAt"> {
  const saved = item.modified_at === undefined ? Number.NaN : Date.parse(item.modified_at)
  // Without a saved time nothing is written: the formatted line includes the event time only when a saved time exists.
  if (Number.isNaN(saved)) return {}
  // Time anchors: a conversation passage happened when its first message was sent, not when the batch's earliest
  // message was (`entries.occurred_at`). The stamp is in the text itself.
  const turn = anchors && item.occurred_at !== undefined ? firstTurnTime(item.text) : undefined
  const occurredIso = turn ?? item.occurred_at
  const occurred = occurredIso === undefined ? Number.NaN : Date.parse(occurredIso)
  const eventDate = Number.isNaN(occurred) ? item.stated_date : zonedDate(new Date(occurred), timeZone)
  return { savedAt: zonedDateTime(new Date(saved), timeZone), ...(eventDate === undefined ? {} : { occurredAt: eventDate }) }
}

/**
 * Shape of evidence for the model: title, text, citation label and times. Source type and path stay out of the prompt.
 */
function answerContexts(items: readonly RoutedItem[], timeZone: string, env: Engine["env"], standing: ReadonlySet<string>): readonly AnswerContext[] {
  const anchors = timeAnchorsEnabled(env)
  const mask = answerMasksSecrets(env)
  const history = answerValueHistoryEnabled(env)
  return items.map((item, index) => {
    const own = maskedEvidenceText(anchors ? annotateRelativeDates(item.text) : item.text, mask)
    const line = history ? valueLine(item) : undefined
    const text = line === undefined ? own : `${own}\n${maskedEvidenceText(line, mask)}`
    // Standing context: the model is told which items carry the user's standing rules or preferences, so it applies
    // them to a task they share no word with (`MIRABASE_CONTEXT_STANDING`).
    const title = standing.has(item.entry_id) && item.freshness === undefined ? `Standing preference or rule · ${item.title}` : item.title
    return { index: index + 1, label: item.citation_id, title, text, ...evidenceTimes(item, timeZone, anchors) }
  })
}

function evidenceOf(item: RoutedItem): DeveloperAnswerEvidence {
  return {
    citation_id: item.citation_id, entry_id: item.entry_id, version_id: item.version_id,
    ...(item.space_id === undefined ? {} : { space_id: item.space_id }),
    ...(item.path === undefined ? {} : { path: item.path }),
    ...(item.url === undefined ? {} : { url: item.url }),
    ...(item.occurred_at === undefined ? {} : { occurred_at: item.occurred_at }),
    ...(item.modified_at === undefined ? {} : { modified_at: item.modified_at }),
    ...(item.stated_date === undefined ? {} : { stated_date: item.stated_date }),
    ...(item.stated_date_from === undefined ? {} : { stated_date_from: item.stated_date_from }),
    title: item.title, source: item.source,
  }
}

/** Lists only citations used in the answer, in order of first appearance. */
function citationsOf(items: readonly RoutedItem[], cited: readonly string[], mask: boolean): readonly DeveloperAnswerCitation[] {
  const byId = new Map(items.map((item) => [item.citation_id, item]))
  return cited.flatMap((id) => {
    const item = byId.get(id)
    return item === undefined ? [] : [{ ...evidenceOf(item), text: maskedEvidenceText(item.text, mask) }]
  })
}

/**
 * Sources an answer does not read by default (`ContextPlanInput.defaultOff`): they nominate without regard to
 * relevance. A caller's `weights` override this.
 */
const ANSWER_DEFAULT_OFF = ["changes", "skills"] as const

/**
 * Recheck before content leaves the process: the evidence still exists and the key is still valid. Used both before the
 * model and before returning the answer.
 */
async function stillAuthorized(engine: Engine, auth: AuthContext, routed: ContextRouteResult): Promise<void> {
  await routed.finalCheck()
  await recheckApiKey(engine.db, auth)
}

type Routed = { readonly routed: ContextRouteResult; readonly traceId: string; readonly explain?: ExplainRecorder }

/**
 * Retrieval stage: same per-tier deadline and timeout error code as `context`. On timeout the route is cancelled and
 * the slot is released only after the underlying query settles.
 */
async function routeEvidence(options: {
  readonly engine: Engine
  readonly auth: AuthContext
  readonly input: DeveloperAnswerRequest
  readonly spaces: readonly string[]
  readonly knobs?: RetrievalKnobs
  readonly lease: CloudOperationLease
  readonly signal: AbortSignal
}): Promise<Routed> {
  const { engine, auth, input, spaces, lease } = options
  const history = clampAnswerHistory(input.history)
  const task = standaloneRetrievalQuery(input.question, history, MAX_QUERY_CHARS)
  const cancellation = new AbortController()
  const signal = AbortSignal.any([options.signal, cancellation.signal])
  const traceId = newId("trc")
  const explain = input.explain === true ? createExplainRecorder() : undefined
  const knobs = options.knobs ?? resolveRetrievalKnobs(engine.env, auth.tenant_id, spaces, input)
  // `as_of`: the evidence is selected as of that moment, and the model's "today" follows it (`retrievalReferenceTime`).
  const asOf = retrievalMoment(input)
  const work = async (): Promise<Routed> => {
    const routed = await routeContext(engine, auth, {
      knobs,
      task,
      ...(explain === undefined ? {} : { explain }),
      // Table aggregation reads only this question: in a follow-up, `task` carries the previous question, and the two
      // filters must not be combined.
      tableQuestion: input.question,
      clock: { now: retrievalReferenceTime(input), ...(input.timezone === undefined ? {} : { timeZone: input.timezone }) },
      memoryView: false,
      defaultOff: ANSWER_DEFAULT_OFF,
      ...(asOf === undefined ? {} : { asOf: asOf.text }),
      // Time hints come from this question only: in a query rewritten with history, an earlier turn's "last week" is
      // not this question's window.
      // The memory each item carries, read with the context endpoint's visibility (`readConfirmedFactMemories`, after the
      // recheck, as of the same moment): without it `valueLine` never fires and a replaced value reaches the model with no
      // word of what replaced it.
      ...(memoryEvidenceEnabled(engine.env) ? {
        evidence: planEvidenceRead(input.question, engine.env, retrievalReferenceTime(input), input.timezone),
        factMemories: (ids: readonly string[]) => readConfirmedFactMemories(engine, auth, ids, asOf),
        // Knowledge items (`MIRABASE_CONTEXT_KNOWLEDGE`): document facts with the knowledge layer's visibility and counts.
        ...(contextKnowledgeEnabled(engine.env) ? { knowledgeFacts: (facts: Parameters<KnowledgeFactReader>[0]) => readContextKnowledgeFacts(engine, auth, facts) } : {}),
      } : {}),
      ...(input.purpose === undefined ? {} : { purpose: input.purpose }),
      ...(input.weights === undefined ? {} : { weights: input.weights }),
      ...(knobs.tier === undefined ? {} : { tier: knobs.tier }),
      ...(input.budget_tokens === undefined
        ? { budgetTokens: answerBudgetTokens(engine.env), candidateBudgetTokens: DEFAULT_CONTEXT_BUDGET_TOKENS }
        : { budgetTokens: input.budget_tokens }),
      ...(input.filter === undefined && keyMetadataScope(auth) === undefined ? {} : { narrowing: retrievalNarrowing(input.filter, keyMetadataScope(auth)) }),
    }, spaces, traceId, signal)
    const { context, plan } = routed
    await persistContextTrace(engine, auth, {
      traceId,
      action: "retrieval.answer",
      citations: context.items.map((item) => ({ entry_id: item.entry_id, version_id: item.version_id, citation_id: item.citation_id, source: item.source })),
      retrieval: {
        purpose: plan.purpose, tier: plan.tier, rules_fired: context.route.rules_fired, sources: context.route.sources,
        tokens_used: context.tokens_used, budget_tokens: context.budget_tokens, partial: context.partial, answer: true,
      },
    })
    return { routed, traceId, ...(explain === undefined ? {} : { explain }) }
  }
  const result = await runBeforeRetrievalDeadline({
    deadlineAtMs: Date.now() + contextTierDeadlineMs(knobs.tier), signal,
    onDetached: (settled) => lease.holdUntil(settled),
    work,
  })
  if (result === RETRIEVAL_DEADLINE_EXCEEDED) {
    cancellation.abort(new DOMException("answer retrieval deadline", "TimeoutError"))
    throw retrievalDeadlineError()
  }
  return result
}

/**
 * The answer and the distilled facts it served: only the facts behind entries cited in the answer, none on abstain. The
 * route records served facts when dreaming is enabled; nothing is written here.
 */
export type DeveloperAnswerRun = { readonly response: DeveloperAnswer; readonly servedFactIds: readonly string[] }

export async function runDeveloperAnswer(options: {
  readonly engine: Engine
  readonly auth: AuthContext
  readonly input: DeveloperAnswerRequest
  readonly spaces: readonly string[]
  /**
   * Retrieval knobs resolved by the route before the stream opens (`recall/retrieval-profiles.ts`). Resolved here when
   * omitted.
   */
  readonly knobs?: RetrievalKnobs
  readonly lease: CloudOperationLease
  readonly signal: AbortSignal
  /**
   * Sink for streamed text (`stream: true`). Text passes three stages before leaving: citation sanitizing, the abstain
   * hold (an answer that is only an abstain sentence sends nothing), and the evidence gate (a piece is released only
   * after a recheck made after it was produced). The return value is still the complete answer and is authoritative
   * when citation repair replaced the text. Omitted means no streaming.
   */
  readonly emit?: (text: string) => void
  /**
   * Start frame for streaming: called once after retrieval and the first recheck pass, before the model produces text.
   * Carries only what the answer returns anyway: pack id, entry count, `partial`, and the evidence list without text
   * when `include: ["evidence"]` is set.
   */
  readonly onEvidence?: (start: Pick<DeveloperAnswer, "pack_id" | "evidence_count" | "partial" | "evidence">) => void
  /**
   * Called once when the model call has returned, before checking whether the client disconnected. The route charges
   * the per-call fee from this point, even if the client disconnects afterwards.
   */
  readonly onGenerated?: () => void
}): Promise<DeveloperAnswerRun> {
  const { engine, auth, input, signal } = options
  const deadlineMs = answerDeadlineMs(engine.env)
  const deadlineAtMs = deadlineMs === undefined ? undefined : Date.now() + deadlineMs
  const { routed, traceId, explain } = await routeEvidence(options)
  try {
    await stillAuthorized(engine, auth, routed)
    options.onEvidence?.({
      pack_id: routed.packId, evidence_count: routed.context.items.length, partial: routed.context.partial,
      ...(input.include?.includes("evidence") === true ? { evidence: routed.context.items.map(evidenceOf) } : {}),
    })
    const generated = await generate(engine, auth, input, routed, traceId, signal, options.emit, options.onGenerated, deadlineAtMs)
    const explained = explain === undefined ? generated : withExplain(generated, routed, explain)
    const asOf = retrievalMoment(input)
    const response = asOf === undefined ? explained
      : { ...explained, as_of: { time: asOf.iso, not_searchable: await readNotSearchableAt(engine, auth, options.spaces, asOf) } }
    log.info("developer_answer.completed", {
      recall_trace_id: traceId, evidence_count: response.evidence_count, status: response.status,
      ...(response.reason === undefined ? {} : { reason: response.reason }),
    })
    // Product event for an answer with citations; abstains do not count.
    if (response.status === "answered") {
      await hostedPorts()?.productEvents.answerSucceeded(engine, auth.tenant_id, { citations: response.citations.length, streamed: options.emit !== undefined })
    }
    return { response, servedFactIds: response.status === "answered" ? routed.servedFactIds(response.citations) : [] }
  } catch (error) {
    await discardCloudRetrievalTrace(engine, traceId)
    log.info("developer_answer.failed", {
      recall_trace_id: traceId, code: error instanceof EngineError ? error.code : "internal_error",
    })
    throw error
  }
}

/**
 * `explain: true`: adds how each citation and evidence item was retrieved, plus a retrieval summary and per-sentence
 * citations. Attached after generation; it does not enter the prompt or change citation order.
 */
function withExplain(response: DeveloperAnswer, routed: ContextRouteResult, explain: ExplainRecorder): DeveloperAnswer {
  const items = routed.context.items
  const explanations = routed.explainItems?.(items) ?? []
  const byCitation = new Map<string, HitExplain>(items.map((item, index) => [item.citation_id, explanations[index] ?? { found_by: [] }]))
  const attach = <T extends { readonly citation_id: string }>(entry: T): T & { readonly explain: HitExplain } =>
    ({ ...entry, explain: byCitation.get(entry.citation_id) ?? { found_by: [] } })
  return {
    ...response,
    citations: response.citations.map(attach),
    ...(response.evidence === undefined ? {} : { evidence: response.evidence.map(attach) }),
    explain: { ...explain.summary(), sentences: response.status === "answered" ? answerSentences(response.answer) : [] },
  }
}

async function generate(
  engine: Engine,
  auth: AuthContext,
  input: DeveloperAnswerRequest,
  routed: ContextRouteResult,
  traceId: string,
  signal: AbortSignal,
  emit?: (text: string) => void,
  onGenerated?: () => void,
  deadlineAtMs?: number,
): Promise<DeveloperAnswer> {
  const { context } = routed
  const items = context.items
  const common = {
    ...(input.include?.includes("evidence") === true ? { evidence: items.map(evidenceOf) } : {}),
    evidence_count: items.length, pack_id: routed.packId, partial: context.partial, route: context.route,
  }
  // No evidence means no model call: no user data leaves the process.
  if (items.length === 0) return { status: "abstained", answer: "", reason: "no_evidence", citations: [], ...common }
  const history = clampAnswerHistory(input.history)
  const labels = { known: new Set(items.map((item) => item.citation_id)) }
  // The model's "today" follows the request's reference time and time zone, so relative dates are right for a caller in
  // another time zone or for an old message.
  const timeZone = resolveAnswerTimezone(input.timezone, engine.env)
  const contexts = answerContexts(items, timeZone, engine.env, routed.standingEntries)
  const outputLanguage = resolveAnswerOutputLanguage(input.output_language)
  const providerOptions = {
    citationMode: "labeled",
    requestInfo: { today: zonedToday(retrievalReferenceTime(input), timeZone), timeZone },
    ...(outputLanguage === undefined ? {} : { outputLanguage }),
    // The short prompt and compact evidence written for this API, always (`developerAnswerPrompt`: `shared` no longer
    // brings the App prompt back); the personal app's answer routes never set it.
    promptProfile: developerAnswerPrompt(engine.env),
    ...memoryNotesOf(engine.env),
  } as const
  // The answer deadline (`answerDeadlineMs`): when it passes, the model calls stop and the caller gets the evidence with
  // `reason: "deadline_exceeded"` instead of waiting for a slow model. Streamed text already sent is superseded by the
  // final frame, as after a citation repair.
  const late = (): DeveloperAnswer => ({
    status: "abstained", answer: "", reason: "deadline_exceeded", citations: [], ...common, evidence: items.map(evidenceOf), partial: true,
  })
  const remaining = deadlineAtMs === undefined ? Number.POSITIVE_INFINITY : deadlineAtMs - Date.now()
  if (remaining <= 0) return late()
  const deadline = new AbortController()
  const timer = Number.isFinite(remaining) ? setTimeout(() => deadline.abort(new DOMException("answer deadline", "TimeoutError")), remaining) : undefined
  timer?.unref?.()
  const pastDeadline = (): boolean => deadline.signal.aborted && !signal.aborted
  try {
    return await generateWithin(deadline.signal)
  } catch (error) {
    if (pastDeadline()) {
      await stillAuthorized(engine, auth, routed)
      return late()
    }
    throw error
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }

  async function generateWithin(deadlineSignal: AbortSignal): Promise<DeveloperAnswer> {
    // When streaming, the model has its own abort signal: the gate stops it as soon as evidence has changed.
    const generation = new AbortController()
    const stopGeneration = (): void => generation.abort(signal.reason)
    if (signal.aborted) stopGeneration()
    else signal.addEventListener("abort", stopGeneration, { once: true })
    const call = (draft: string | undefined, onDelta?: (chunk: string) => void) => engine.answerer.generateAnswer(
      input.question, contexts, onDelta, history, undefined, AbortSignal.any([draft === undefined ? generation.signal : signal, deadlineSignal]),
      draft === undefined ? providerOptions : { ...providerOptions, repairDraft: draft },
    )
    const gate = emit === undefined ? undefined : createEvidenceGatedDeltas({
      emit,
      // Missing evidence or a revoked key (409 / 401 / 403) counts as changed. Other errors (a database blip) do not
      // release text and are left to the recheck after generation.
      verify: async () => {
        try {
          await stillAuthorized(engine, auth, routed)
          return true
        } catch (error) {
          if (error instanceof EngineError && error.status < 500) return false
          throw error
        }
      },
      onRevoked: () => generation.abort(new DOMException("evidence changed during generation", "AbortError")),
    })
    let result: Awaited<ReturnType<typeof call>>
    try {
      if (gate === undefined) result = await call(undefined)
      else {
        const hold = createAbstainHold((chunk) => gate.push(chunk), [DEVELOPER_ABSTAIN_SENTINEL, ABSTAIN_ANSWER], isDeveloperAbstainAnswer)
        const citations = createLabeledCitationStream(labels, (chunk) => hold.push(chunk))
        result = await call(undefined, (chunk) => citations.push(chunk))
        citations.end()
        hold.end()
      }
      onGenerated?.()
    } catch (error) {
      await gate?.settle()
      // The gate stopped the model: surface the real cause (409 or 401) instead of a cancellation.
      if (gate?.revoked === true && !signal.aborted) await stillAuthorized(engine, auth, routed)
      throw error
    } finally {
      signal.removeEventListener("abort", stopGeneration)
    }
    await gate?.settle()
    signal.throwIfAborted()
    if (gate?.revoked === true) {
      await stillAuthorized(engine, auth, routed)
      throw new EngineError("evidence_changed", 409, "Evidence changed during generation.")
    }
    if (pastDeadline()) throw deadlineSignal.reason
    if (result.kind === "not_configured") throw answerNotConfigured()
    // `reason` holds adapter and upstream detail and stays out of the response; diagnose through server logs and the
    // trace id.
    if (result.kind === "failed") throw modelFailed()
    const firstPass = sanitizeLabeledAnswer(result.answer, labels)
    const repair = await repairUncitedAnswer({
      draft: result.answer,
      sanitized: firstPass,
      labels,
      // A failed recheck throws (409 / 401) instead of becoming a boolean: the two codes mean different things to the
      // caller.
      beforeRepair: async () => {
        await stillAuthorized(engine, auth, routed)
        return true
      },
      regenerate: (draft) => call(draft),
      signal,
      traceId,
      // Without history the question is complete, so a clarifying question back means the model did not read it; repair
      // once as for an uncited answer.
      clarifyingNeedsRepair: (history?.length ?? 0) === 0,
      onRepairFailure: "report",
      isAbstain: isDeveloperAbstainAnswer,
    })
    if (pastDeadline()) throw deadlineSignal.reason
    if (repair.kind === "evidence_changed") throw new EngineError("evidence_changed", 409, "Evidence changed before citation repair.")
    // The draft had no citation and the call that should add them failed: retryable, never an uncited answer (K2).
    if (repair.kind === "repair_failed") throw modelFailed()
    // Evidence can be deleted or the key revoked during generation: recheck before returning the answer.
    await stillAuthorized(engine, auth, routed)
    const { uncited } = repair
    if (uncited) return { status: "abstained", answer: "", reason: "insufficient_evidence", citations: [], ...common }
    // Abstain only when the whole answer is the abstain token (or the App sentence a model may still print); a partial
    // answer keeps its text without it (`withoutDeveloperAbstain`), so no Chinese App sentence reaches the developer.
    if (isDeveloperAbstainAnswer(repair.sanitized.text)) return { status: "abstained", answer: "", reason: "model_abstained", citations: [], ...common }
    const cleaned = withoutDeveloperAbstain(repair.sanitized.text)
    const sanitized = cleaned === repair.sanitized.text ? repair.sanitized : { ...repair.sanitized, text: cleaned }
    await persistCloudAnswerText(engine, traceId, sanitized.text)
    // After the last recheck passes, release what the gate still holds. If repair replaced the text, the held piece
    // belongs to the old draft and is not sent; the final frame is authoritative.
    if (sanitized === firstPass) gate?.flush()
    return { status: "answered", answer: sanitized.text, citations: citationsOf(items, sanitized.cited, answerMasksSecrets(engine.env)), ...common }
  }
}

/** System lines the memory capabilities add to the developer answer prompt (`memory/capability-switches.ts`). */
function memoryNotesOf(env: Engine["env"]): { readonly memoryNotes?: readonly string[] } {
  const notes = [
    ...(standingContextEnabled(env) ? [STANDING_RULES_NOTE] : []),
    ...(directiveMode(env) === "apply" ? [FORGET_NOTE] : []),
  ]
  return notes.length === 0 ? {} : { memoryNotes: notes }
}

/**
 * Value history for the answer model (`MIRABASE_ANSWER_VALUE_HISTORY`): the distilled memory an item carries, with the
 * time it became true and, when a newer value replaced it, until when and by what. "Where did I work in March" between a
 * January and a July statement is then a lookup in a stated interval, not an inference the model may refuse. Only items
 * that carry a dated or replaced memory get the line; the memory comes from the attribute timeline already computed for
 * the context pack (`carriedFactMemories`).
 */
function valueLine(item: RoutedItem): string | undefined {
  const memory = item.memory as (RoutedItem["memory"] & { readonly replaced_by?: { readonly text: string } }) | undefined
  if (memory === undefined || (memory.valid_from === undefined && memory.valid_to === undefined && memory.replaced_by === undefined)) return undefined
  const day = (iso: string): string => iso.slice(0, 10)
  const span = [
    ...(memory.valid_from === undefined ? [] : [`true from ${day(memory.valid_from)}`]),
    ...(memory.valid_to === undefined ? [] : [`until ${day(memory.valid_to)}`]),
    ...(memory.replaced_by === undefined ? [] : [`then replaced by: ${memory.replaced_by.text}`]),
  ]
  return `Distilled memory: ${memory.text} (${span.join("; ")})`
}
