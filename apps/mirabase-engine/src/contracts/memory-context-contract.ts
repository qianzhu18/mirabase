import { z } from "zod"
import { cloudInputString } from "../requests/cloud-input-string.js"

export const MemoryContextPurposeSchema = z.enum(["assistant", "agent_start", "answer", "companion"])
export const MemoryContextRequestSchema = z.object({
  purpose: MemoryContextPurposeSchema,
  budget_tokens: z.coerce.number().int().min(1).max(2000).optional(),
  locale: cloudInputString(64, "trim", "nonempty").optional(),
}).strict()
export type MemoryContextRequest = z.infer<typeof MemoryContextRequestSchema>

const Id = cloudInputString(256, "trim", "nonempty")
export const MemoryContextSectionSchema = z.object({
  source: z.enum(["account", "agent", "project", "usage"]),
  kind: z.string(),
  text: z.string(),
  confidence: z.number().min(0).max(1),
  valid_until: z.iso.datetime({ offset: true }).optional(),
  source_ref: z.object({
    memory_id: Id.optional(), candidate_id: Id.optional(), claim_id: Id.optional(),
    entry_id: Id.optional(), version_id: Id.optional(), space_id: Id.optional(),
    recorded_at: z.iso.datetime({ offset: true }),
    valid_from: z.iso.datetime({ offset: true }),
  }).strict(),
}).strict()
export const MemoryContextResponseSchema = z.object({
  sections: z.array(MemoryContextSectionSchema),
  omitted: z.array(z.object({ reason: z.enum([
    "budget", "expired", "not_yet_valid", "sensitive", "superseded", "not_confirmed", "purpose_policy", "empty",
  ]), count: z.number().int().positive() }).strict()),
  // `used` counts cl100k_base tokens of the full JSON of `sections`, including provenance and freshness. The envelope
  // is not counted.
  budget: z.object({ used: z.number().int().nonnegative(), limit: z.number().int().min(1).max(2000) }).strict(),
}).strict()
export type MemoryContextSection = z.infer<typeof MemoryContextSectionSchema>
export type MemoryContextResponse = z.infer<typeof MemoryContextResponseSchema>
