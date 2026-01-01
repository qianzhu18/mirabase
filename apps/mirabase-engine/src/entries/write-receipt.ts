import { z } from "zod"
import { DeletionStatusSchema, EntryStatusSchema } from "../contract.js"
export const DeduplicatedIntoSchema = z.object({ entry_id: z.string(), version_id: z.string(),
  reason: z.enum(["same_source", "same_original", "same_filename", "near_duplicate"]) }).strict()
export const DuplicateResolutionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("keep_both") }).strict(),
  z.object({ action: z.literal("replace"), entry_id: z.string().min(1).max(256), base_version_id: z.string().min(1).max(256) }).strict(),
])
/** Stored internally in the existing command ledger; preserve the exact version on retries. */
export const DurableEntryReceiptSchema = z.object({
  version_created: z.boolean().optional(), checkbox_only: z.boolean().optional(),
  entry_id: z.string(), version_id: z.string(), status: EntryStatusSchema,
  effective: z.boolean(), trace_id: z.string(), current_version_id: z.string().optional(),
  latest_version_id: z.string().optional(), latest_version_status: EntryStatusSchema.optional(),
  deletion_status: DeletionStatusSchema.optional(), mode: z.enum(["delete", "purge"]).optional(), deduped: z.boolean().optional(),
  proposal: z.object({ proposal_id: z.string(), base_version_id: z.string(), proposed_version_id: z.string() }).optional(),
  needs_confirmation: z.boolean().optional(), deduplicated_into: DeduplicatedIntoSchema.optional(),
}).strip().transform(value => ({
  ...(value.version_created === undefined ? {} : { version_created: value.version_created }),
  ...(value.checkbox_only === undefined ? {} : { checkbox_only: value.checkbox_only }),
  entry_id: value.entry_id,
  version_id: value.version_id,
  status: value.status,
  effective: value.effective,
  trace_id: value.trace_id,
  ...(value.current_version_id === undefined ? {} : { current_version_id: value.current_version_id }),
  ...(value.latest_version_id === undefined ? {} : { latest_version_id: value.latest_version_id }),
  ...(value.latest_version_status === undefined ? {} : { latest_version_status: value.latest_version_status }),
  ...(value.deletion_status === undefined ? {} : { deletion_status: value.deletion_status }),
  ...(value.mode === undefined ? {} : { mode: value.mode }),
  ...(value.deduped === undefined ? {} : { deduped: value.deduped }),
  ...(value.proposal === undefined ? {} : { proposal: value.proposal }),
  ...(value.needs_confirmation === undefined ? {} : { needs_confirmation: value.needs_confirmation }),
  ...(value.deduplicated_into === undefined ? {} : { deduplicated_into: value.deduplicated_into }),
}))
