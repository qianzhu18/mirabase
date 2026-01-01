import { z } from "zod"
import { EvidenceLocatorSchema } from "./locator-contract.js"

const IdentitySchema = z.string().min(1)
const MetadataFields = {
  unit_kind: z.enum(["block", "page_block", "image", "audio_segment"]),
  content_hash: z.string().regex(/^[0-9a-f]{64}$/),
  locators: z.array(EvidenceLocatorSchema).min(1).max(4096),
  speaker_or_author: z.string().nullable(),
  parent_id: IdentitySchema.nullable(),
  prev_id: IdentitySchema.nullable(),
  next_id: IdentitySchema.nullable(),
} as const

export const ChunkEvidenceMetadataSchema = z.object({
  format: z.literal("mirabase.chunk-evidence/1"),
  table: z.object({ sheet: z.string().nullable(), sheet_index: z.number().int().nonnegative(), row_start: z.number().int().positive(), row_end: z.number().int().positive(), col_start: z.number().int().positive(), col_end: z.number().int().positive() }).strict().optional(),
  ...MetadataFields,
}).strict()

export const EvidenceUnitSchema = z.object({
  id: IdentitySchema,
  space_id: IdentitySchema.nullable(),
  entry_id: IdentitySchema,
  version_id: IdentitySchema,
  content_text: z.string().min(1),
  captured_at: z.iso.datetime({ offset: true }),
  event_time: z.iso.datetime({ offset: true }).nullable(),
  context_prefix: z.string().nullable(),
  ...MetadataFields,
}).strict().refine((unit) => ![unit.parent_id, unit.prev_id, unit.next_id].includes(unit.id), {
  message: "an evidence unit cannot reference itself as a parent or neighbor",
})
