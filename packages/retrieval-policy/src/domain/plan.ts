export type RecallProfile = "knowledge" | "memory" | "experience"

export type RecallPlan = {
  readonly profile: RecallProfile
  readonly candidateBreadth: "configured" | "pool"
  readonly relevanceDecision: "reranker" | "reader"
  readonly evidenceUnit: "chunk" | "entry"
  readonly maxChunksPerEntry: number
  readonly semanticProjection: "none" | "memory-facts" | "learned-experience" | "knowledge-facts"
}

export type RecallPlanOptions = {
  // Source-type profile switch (MIRABASE_SOURCE_PROFILES): when on, the knowledge profile adds the atomic-fact
  // projection branch (the retrieval unit differs from the evidence unit); when off the plan is unchanged.
  readonly sourceProfiles?: boolean
}

export function createRecallPlan(profile: RecallProfile = "knowledge", options?: RecallPlanOptions): RecallPlan {
  switch (profile) {
    case "knowledge":
      return {
        profile,
        candidateBreadth: "configured",
        relevanceDecision: "reranker",
        evidenceUnit: "chunk",
        maxChunksPerEntry: 2,
        semanticProjection: options?.sourceProfiles === true ? "knowledge-facts" : "none",
      }
    case "memory":
      return {
        profile,
        candidateBreadth: "pool",
        relevanceDecision: "reader",
        evidenceUnit: "entry",
        maxChunksPerEntry: 1,
        semanticProjection: "memory-facts",
      }
    case "experience":
      return {
        profile,
        candidateBreadth: "pool",
        relevanceDecision: "reader",
        evidenceUnit: "entry",
        maxChunksPerEntry: 1,
        semanticProjection: "learned-experience",
      }
    default:
      throw new Error(`Unknown recall profile: ${String(profile satisfies never)}`)
  }
}
