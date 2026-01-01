import { z } from "zod"
import type { UserContextItem } from "../domain/user-context.js"

const IdentitySchema = z.string().regex(/^[^\s\u0000-\u001f\u007f]+$/)
const TimestampSchema = z.iso.datetime({ offset: true })

// Date is used only for the time zone and whole seconds; fractional parts are compared directly to keep PostgreSQL's
// microsecond order.
function compareTimestamps(left: string, right: string): number {
  const seconds = Math.floor(Date.parse(left) / 1000) - Math.floor(Date.parse(right) / 1000)
  if (seconds !== 0) return seconds
  const a = /\.(\d+)/.exec(left)?.[1] ?? ""
  const b = /\.(\d+)/.exec(right)?.[1] ?? ""
  const width = Math.max(a.length, b.length)
  const paddedA = a.padEnd(width, "0")
  const paddedB = b.padEnd(width, "0")
  return paddedA < paddedB ? -1 : paddedA > paddedB ? 1 : 0
}

/** Record contract: never fills in a missing scope, source, confirmation or audit time. */
export const UserContextItemSchema: z.ZodType<UserContextItem> = z.object({
  id: IdentitySchema,
  statement: z.string().refine((value) => value.trim().length > 0, "statement must not be blank"),
  scope: z.union([z.literal("global"), z.templateLiteral(["space:", IdentitySchema])]),
  source_kind: z.enum(["manual", "annotation", "confirmed_suggestion"]),
  source_annotation_ids: z.array(IdentitySchema),
  valid_at: TimestampSchema.nullable(),
  invalid_at: TimestampSchema.nullable(),
  created_at: TimestampSchema,
  expired_at: TimestampSchema.nullable(),
  status: z.enum(["active", "superseded", "retracted"]),
  superseded_by: IdentitySchema.nullable(),
  confidence: z.literal(1).optional(),
}).strict().superRefine((item, ctx) => {
  if (item.source_kind !== "manual" && item.source_annotation_ids.length === 0) {
    ctx.addIssue({ code: "custom", path: ["source_annotation_ids"], message: "non-manual context requires annotation sources" })
  }
  if (new Set(item.source_annotation_ids).size !== item.source_annotation_ids.length) {
    ctx.addIssue({ code: "custom", path: ["source_annotation_ids"], message: "annotation sources must be distinct" })
  }
  if (item.source_kind === "confirmed_suggestion" ? item.confidence !== 1 : item.confidence !== undefined) {
    ctx.addIssue({ code: "custom", path: ["confidence"], message: "only confirmed suggestions carry confidence, which must be 1" })
  }
  if ((item.status === "active") !== (item.expired_at === null)) {
    ctx.addIssue({ code: "custom", path: ["expired_at"], message: "only active records have an open system interval" })
  }
  if ((item.status === "superseded") !== (item.superseded_by !== null) || item.superseded_by === item.id) {
    ctx.addIssue({ code: "custom", path: ["superseded_by"], message: "only superseded records require a distinct successor" })
  }
  if (item.valid_at !== null && item.invalid_at !== null && compareTimestamps(item.valid_at, item.invalid_at) >= 0) {
    ctx.addIssue({ code: "custom", path: ["invalid_at"], message: "world validity must end after it starts" })
  }
  if (item.expired_at !== null && compareTimestamps(item.created_at, item.expired_at) > 0) {
    ctx.addIssue({ code: "custom", path: ["expired_at"], message: "system time cannot end before the record was created" })
  }
})
