import {
  resolveAnswerContexts,
  resolveCandidatesPerBranch,
  resolveMaxChunksPerEntry,
  resolveRerankMinScore,
  resolveRerankPool,
  resolveRerankReturn,
  resolveTopK,
} from "../domain/funnel.js"
import { createRecallPlan, type RecallPlan, type RecallProfile } from "../domain/plan.js"

export type RecallPolicyInput = {
  readonly profile?: RecallProfile | undefined
  /** The protocol layer may pass its own default explicitly; the deployment default is read only when it is absent. */
  readonly topK?: number | undefined
  readonly sourceProfiles?: boolean | undefined
}

/** The serializable effective policy; it holds no query, scope, text or credentials. */
export type RecallPolicy = RecallPlan & {
  readonly version: "mirabase.retrieval-policy/1"
  readonly candidatesPerBranch: number
  /** Fixed limits of the projection branches; they are not the configurable dense/FTS widths. */
  readonly factCandidatesPerBranch: number
  readonly relationCandidatesPerBranch: number
  readonly rerankPool: number
  readonly topK: number
  /** Planned upper bound; the actual request is clamped again to the authorized pool size. */
  readonly rerankTopN: number
  readonly rerankMinScore: number | null
  readonly answerContexts: number
}

/**
 * Resolves the policy once so execution and trace share the result, instead of the log reading the environment again
 * and getting different settings.
 */
export function resolveRecallPolicy(
  input: RecallPolicyInput,
  environment: Readonly<Record<string, string | undefined>>,
): RecallPolicy {
  const plan = createRecallPlan(input.profile, { sourceProfiles: input.sourceProfiles === true })
  const topK = input.topK ?? resolveTopK(environment)
  if (!Number.isInteger(topK) || topK < 1 || topK > 50) {
    throw new RangeError("topK must be an integer between 1 and 50")
  }
  const rerankPool = resolveRerankPool(environment)
  return Object.freeze({
    ...plan,
    version: "mirabase.retrieval-policy/1",
    candidatesPerBranch: resolveCandidatesPerBranch(environment),
    factCandidatesPerBranch: 24,
    relationCandidatesPerBranch: 24,
    rerankPool,
    topK,
    rerankTopN: plan.candidateBreadth === "pool"
      ? rerankPool
      : resolveRerankReturn(environment, rerankPool),
    rerankMinScore: plan.relevanceDecision === "reader" ? null : resolveRerankMinScore(environment) ?? null,
    maxChunksPerEntry: resolveMaxChunksPerEntry(environment, plan.maxChunksPerEntry),
    answerContexts: resolveAnswerContexts(environment),
  })
}
