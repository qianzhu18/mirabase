import { z } from "zod"

import { cloudInputString } from "../requests/cloud-input-string.js"
import { AccountMemoryKindSchema } from "../memory-store/contract.js"

const IdSchema = cloudInputString(256, "trim", "nonempty")
const BodyIdempotencyKeySchema = cloudInputString(512, "trim", "nonempty")

export const CreateMemoryCandidateRequestSchema = z.object({
  title: cloudInputString(512, "trim", "nonempty"),
  content: cloudInputString(2_000_000, "preserve", "nonempty"),
  source_reference: cloudInputString(2_048, "trim", "nonempty").optional(),
  supporting_entry_ids: z.array(IdSchema).max(128).optional(),
  /** Opt in to the owner's account plane. Existing Space-target proposals retain their contract. */
  account_memory: z.object({
    kind: AccountMemoryKindSchema,
    value: z.record(z.string(), z.unknown()).optional(),
    confidence: z.number().min(0).max(1).optional(),
    valid_from: z.iso.datetime({ offset: true }).optional(),
    valid_to: z.iso.datetime({ offset: true }).nullable().optional(),
  }).strict().optional(),
  idempotency_key: BodyIdempotencyKeySchema,
}).strict()

export type CreateMemoryCandidateRequest = Readonly<z.infer<typeof CreateMemoryCandidateRequestSchema>>

export const ConfirmMemoryCandidateRequestSchema = z.object({
  space_id: IdSchema,
  idempotency_key: BodyIdempotencyKeySchema,
  governance_note: cloudInputString(4_096, "trim", "nonempty").optional(),
}).strict()

export type ConfirmMemoryCandidateRequest = Readonly<z.infer<typeof ConfirmMemoryCandidateRequestSchema>>

export const MemoryCandidateStatusSchema = z.enum(["candidate", "confirmed", "rejected"])

export type MemoryCandidateStatus = z.infer<typeof MemoryCandidateStatusSchema>

export const MemoryCandidateSchema = z.object({
  candidate_id: z.string().min(1),
  title: z.string(),
  content: z.string(),
  status: MemoryCandidateStatusSchema,
  created_at: z.string().datetime(),
  memory_id: IdSchema.optional(),
}).strict()

export type MemoryCandidate = Readonly<z.infer<typeof MemoryCandidateSchema>>

/**
 * List projection. Omits `content` on purpose: candidate content can be as large as entry content (2,000,000 code
 * points), so a page of full candidates would be unbounded. Content is returned only when a single candidate is read.
 */
export const MemoryCandidateSummarySchema = z.object({
  candidate_id: z.string().min(1),
  title: z.string(),
  status: MemoryCandidateStatusSchema,
  created_at: z.string().datetime(),
}).strict()

export type MemoryCandidateSummary = Readonly<z.infer<typeof MemoryCandidateSummarySchema>>

/**
 * Reject request. Has no idempotency key on purpose: rejecting creates no new resource, and the candidate status itself
 * makes it idempotent.
 */
export const RejectMemoryCandidateRequestSchema = z.object({
  governance_note: cloudInputString(4_096, "trim", "nonempty").optional(),
}).strict()

export type RejectMemoryCandidateRequest = Readonly<z.infer<typeof RejectMemoryCandidateRequestSchema>>

// Confirming a candidate returns the same accepted receipt as `POST /v1/entries`. Re-exported so the confirm route
// imports it from this contract.
export { AcceptedEntryReceiptSchema, type AcceptedEntryReceipt } from "./entry-contract.js"
