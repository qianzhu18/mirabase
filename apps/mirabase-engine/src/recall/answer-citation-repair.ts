import type { AnswerResult } from "../adapters/llm.js"
import { log } from "../observability/logger.js"
import { isAbstainAnswer } from "./abstain.js"
import { sanitizeLabeledAnswer, type LabeledCitationSet, type SanitizedAnswer } from "./answer-citations.js"

/**
 * Controlled repair of answers without citations, shared by `/v1/retrieval/answer` and `/v2/retrieval/answer`.
 *
 * When citable evidence exists but the answer cites none, the same evidence and the draft go back to the model once, to
 * add citations or switch to the abstain sentence. An answer that still has no citation is `uncited`, and the caller
 * reports `insufficient_evidence`. Clarifying questions need no citation.
 */

/**
 * A short clarifying question needs no citation and does not trigger the repair. Only a whole answer that is one short
 * line ending in a question mark counts.
 */
const CLARIFYING_QUESTION_MAX_CHARS = 80

function isClarifyingQuestion(answer: string): boolean {
  const text = answer.trim()
  return text !== "" && !text.includes("\n") && text.length <= CLARIFYING_QUESTION_MAX_CHARS && /[？?]$/.test(text)
}

export type CitationRepairInput = {
  /** The model's first draft, passed back as `repairDraft`. */
  readonly draft: string
  readonly sanitized: SanitizedAnswer
  readonly labels: LabeledCitationSet
  /**
   * Check before the second model call: `false` means the evidence changed and no more content leaves the process. No
   * check when omitted.
   */
  readonly beforeRepair?: () => Promise<boolean>
  /** Calls the model again with the draft; the caller builds the options (`repairDraft`). */
  readonly regenerate: (draft: string) => Promise<AnswerResult>
  readonly signal: AbortSignal
  /** Used only for logging. */
  readonly traceId: string
  /**
   * Repairs clarifying questions too. `/v2` sets it when the request has no conversation history: with no earlier turn
   * there is no reference to clarify, so a counter-question means the model missed the question. `/v1` leaves it unset.
   */
  readonly clarifyingNeedsRepair?: boolean
  /**
   * What a failed repair call becomes. `draft` (`/v1`, unchanged) answers with the uncited draft. `report` (`/v2`)
   * returns `repair_failed`, so the caller fails the request as retryable instead of returning an answer without a
   * single citation.
   */
  readonly onRepairFailure?: "draft" | "report"
  /** What counts as an abstain: the App sentence (`isAbstainAnswer`, `/v1`) or the developer token (`/v2`). */
  readonly isAbstain?: (text: string) => boolean
}

export type CitationRepairOutcome =
  | { readonly kind: "evidence_changed" }
  | { readonly kind: "repair_failed" }
  | { readonly kind: "settled"; readonly sanitized: SanitizedAnswer; readonly uncited: boolean }

export async function repairUncitedAnswer(input: CitationRepairInput): Promise<CitationRepairOutcome> {
  const { sanitized, labels } = input
  const isAbstain = input.isAbstain ?? isAbstainAnswer
  if (labels.known.size === 0 || sanitized.cited.length > 0 || isAbstain(sanitized.text) ||
      (isClarifyingQuestion(sanitized.text) && input.clarifyingNeedsRepair !== true)) {
    return { kind: "settled", sanitized, uncited: false }
  }
  if (input.beforeRepair !== undefined && !(await input.beforeRepair())) return { kind: "evidence_changed" }
  const repaired = await input.regenerate(input.draft)
  input.signal.throwIfAborted()
  if (repaired.kind === "generated") {
    const next = sanitizeLabeledAnswer(repaired.answer, labels)
    return { kind: "settled", sanitized: next, uncited: next.cited.length === 0 && !isAbstain(next.text) }
  }
  // The repair call itself failed upstream.
  log.warn("answer.citation_repair_failed", { recall_trace_id: input.traceId, kind: repaired.kind })
  if (input.onRepairFailure === "report") return { kind: "repair_failed" }
  // `/v1`: answer with the draft rather than failing the whole answer.
  return { kind: "settled", sanitized, uncited: false }
}
