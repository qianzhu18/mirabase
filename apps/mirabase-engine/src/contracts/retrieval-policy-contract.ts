import { z } from "zod"
import type { RecallPolicy } from "@mirabase/retrieval-policy"

/** A profile only selects retrieval rules; it grants no tier, Space or memory confirmation rights. */
export const PublicRetrievalProfileSchema = z.enum(["knowledge", "memory"])

/**
 * Shares field names with the policy pack and persisted traces. This is a snapshot of rules, not request parameters or
 * execution counts.
 */
export const RetrievalPolicySnapshotSchema = z.object({
  version: z.literal("mirabase.retrieval-policy/1"),
  profile: PublicRetrievalProfileSchema,
  candidateBreadth: z.enum(["configured", "pool"]),
  relevanceDecision: z.enum(["reranker", "reader"]),
  evidenceUnit: z.enum(["chunk", "entry"]),
  maxChunksPerEntry: z.number().int().min(1).max(200),
  semanticProjection: z.enum(["none", "memory-facts", "knowledge-facts"]),
  candidatesPerBranch: z.number().int().min(1).max(200),
  factCandidatesPerBranch: z.number().int().min(1).max(200),
  relationCandidatesPerBranch: z.number().int().min(1).max(200),
  rerankPool: z.number().int().min(1).max(200),
  topK: z.number().int().min(1).max(50),
  rerankTopN: z.number().int().min(1).max(200),
  /** Omitted means the floor is off; a nullable number would be silently dropped by the current Swift generator. */
  rerankMinScore: z.number().min(0).max(1).optional(),
  answerContexts: z.number().int().min(1).max(50),
}).strict()

export function publicRetrievalPolicy(policy: RecallPolicy): z.infer<typeof RetrievalPolicySnapshotSchema> {
  const { rerankMinScore, ...rules } = policy
  return RetrievalPolicySnapshotSchema.parse({
    ...rules,
    ...(rerankMinScore === null ? {} : { rerankMinScore }),
  })
}
