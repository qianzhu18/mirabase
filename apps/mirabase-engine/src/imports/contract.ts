import { z } from "zod"

import { EntryInputSchema } from "../contract.js"

export const ImportSourceKindSchema = z.string().trim().min(1).max(128)
export type ImportSourceKind = z.infer<typeof ImportSourceKindSchema>

export const ImportTierSchema = z.enum(["knowledge", "memory"])
export type ImportTier = z.infer<typeof ImportTierSchema>

// metadata: source-side context produced by adapters. The engine does not interpret it: it is stored, takes part in the
// content_hash identity and is passed through in receipts.
// Known keys of the four adapters (wechat/files/bookmarks/common.errorItem) are declared with the value types the
// adapters produce. .loose() tolerates keys from future adapters, but new keys must be declared here to keep the type
// meaningful.
export const ImportAttachmentMetadataSchema = z
  .object({
    path: z.string(),
    filename: z.string().optional(),
    missing: z.boolean(),
    sha256: z.string().optional(),
    byte_size: z.number().int().optional(),
  })
  .loose()
export type ImportAttachmentMetadata = z.infer<typeof ImportAttachmentMetadataSchema>

export const ImportItemMetadataSchema = z
  .object({
    // wechat chat history
    sender: z.string().optional(),
    participants: z.array(z.object({ name: z.string(), role: z.string() }).loose()).optional(),
    conversation: z.string().optional(),
    attachments: z.array(ImportAttachmentMetadataSchema).optional(),
    // files (a single library file)
    relative_path: z.string().optional(),
    filename: z.string().optional(),
    mime: z.string().optional(),
    byte_size: z.number().int().optional(),
    blob_sha256: z.string().optional(),
    // bookmarks (Netscape bookmarks)
    title: z.string().optional(),
    folder_path: z.array(z.string()).optional(),
    // generic source identifiers
    source_name: z.string().optional(),
    source_format: z.string().optional(),
    // The only key of an error item: path of the source file the adapter could not read.
    source_path: z.string().optional(),
  })
  .loose()
export type ImportItemMetadata = z.infer<typeof ImportItemMetadataSchema>

const ImportIdentityFieldsSchema = z.object({
  external_id: z.string().trim().min(1).max(2048),
  content_hash: z.string().regex(/^[0-9a-f]{64}$/),
  tier: ImportTierSchema,
  metadata: ImportItemMetadataSchema.optional(),
})

export const ReadyImportItemSchema = ImportIdentityFieldsSchema.extend({
  kind: z.literal("ready"),
  input: EntryInputSchema,
  occurred_at: z.string().datetime({ offset: true }).optional(),
  canonical_url: z.string().url().optional(),
}).strict()
export type ReadyImportItem = z.infer<typeof ReadyImportItemSchema>

export const ErrorImportItemSchema = ImportIdentityFieldsSchema.extend({
  kind: z.literal("error"),
  error_code: z.string().trim().min(1).max(128),
  error_message: z.string().trim().min(1).max(4096),
}).strict()
export type ErrorImportItem = z.infer<typeof ErrorImportItemSchema>

export const ImportItemSchema = z.discriminatedUnion("kind", [ReadyImportItemSchema, ErrorImportItemSchema])
export type ImportItem = z.infer<typeof ImportItemSchema>

export const CreateImportRunRequestSchema = z.object({
  source_kind: ImportSourceKindSchema,
  items: z.array(ImportItemSchema).min(1),
}).strict()

export type CreateImportRunRequest = z.infer<typeof CreateImportRunRequestSchema>
