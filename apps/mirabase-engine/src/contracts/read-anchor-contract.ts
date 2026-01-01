import { z } from "zod"
import { EvidenceLocatorSchema } from "@mirabase/evidence"
import { CONTENT_MAX_CHARS } from "../contract.js"
import { READ_MAX_CHARS } from "./read-window.js"

export const ReadAnchorSchema = z.union([
  z.object({ page: z.number().int().positive() }).strict(),
  z.object({ time_ms: z.number().int().nonnegative() }).strict(),
  z.object({ heading: z.string().min(1).max(1000) }).strict(),
  z.object({ cell: z.string().max(128).regex(/^[A-Z]+[1-9][0-9]*(?::[A-Z]+[1-9][0-9]*)?$/u), sheet: z.string().max(256).optional() }).strict(),
  z.object({ offset: z.number().int().min(0).max(CONTENT_MAX_CHARS) }).strict(),
  EvidenceLocatorSchema,
])
export type ReadAnchor = z.infer<typeof ReadAnchorSchema>

export const ReadWindowSchema = z.object({
  offset: z.number().int().nonnegative(), returned_chars: z.number().int().nonnegative(),
  total_chars: z.number().int().nonnegative(), truncated: z.boolean(),
  next_offset: z.number().int().nonnegative().optional(),
  outline: z.array(z.object({ level: z.number().int().min(1).max(6), title: z.string(), offset: z.number().int().nonnegative() }).strict()).optional(),
  locators: z.array(EvidenceLocatorSchema).optional(),
  next_anchor: ReadAnchorSchema.optional(),
}).strict()

export const ReadContentOptionsSchema = z.object({
  anchor: ReadAnchorSchema.optional(),
  offset: z.number().int().min(0).max(CONTENT_MAX_CHARS).optional(),
  max_chars: z.number().int().min(1).max(READ_MAX_CHARS).optional(),
}).strict().refine(input => input.anchor === undefined || input.offset === undefined, "Use anchor or offset, not both")
export type ReadContentOptions = z.infer<typeof ReadContentOptionsSchema>

export const ReadContentQuerySchema = z.object({
  include: z.literal("versions").optional(),
  versions_limit: z.coerce.number().int().min(1).max(100).optional(),
  versions_cursor: z.string().max(256).optional(),
  anchor: z.string().max(4096).transform((value, context) => {
    try { return JSON.parse(value) as unknown } catch {
      context.addIssue({ code: "custom", message: "anchor must be a JSON object" }); return z.NEVER
    }
  }).pipe(ReadAnchorSchema).optional(),
  offset: z.coerce.number().int().min(0).max(CONTENT_MAX_CHARS).optional(),
  max_chars: z.coerce.number().int().min(1).max(READ_MAX_CHARS).optional(),
}).strict().refine(input => input.anchor === undefined || input.offset === undefined, "Use anchor or offset, not both")
