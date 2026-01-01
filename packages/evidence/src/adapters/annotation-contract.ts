import { z } from "zod"
import type { Annotation } from "../domain/annotation.js"
import { EvidenceLocatorSchema } from "./locator-contract.js"

// Same identity rule as user-context-contract: non-empty, no whitespace, no control characters.
const IdentitySchema = z.string().regex(new RegExp("^[^\\s\\u0000-\\u001f\\u007f]+$"))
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

/** Record contract: never fills in a missing version, author, anchor or revision. */
export const AnnotationSchema: z.ZodType<Annotation> = z.object({
  id: IdentitySchema,
  space_id: IdentitySchema,
  entry_id: IdentitySchema,
  version_id: IdentitySchema,
  kind: z.enum(["highlight", "note"]),
  body: z.string().nullable(),
  locators: z.array(EvidenceLocatorSchema),
  quote: z.string().nullable(),
  source_content_hash: IdentitySchema,
  anchor_status: z.enum(["resolved", "orphaned"]),
  author_principal_id: IdentitySchema,
  created_at: TimestampSchema,
  updated_at: TimestampSchema,
  revision: z.int().min(1),
}).strict().superRefine((annotation, ctx) => {
  // A note exists for its words. An empty note would be retrieved as something the user said while saying nothing.
  if (annotation.kind === "note" && (annotation.body === null || annotation.body.trim().length === 0)) {
    ctx.addIssue({ code: "custom", path: ["body"], message: "a note must carry the user's own words" })
  }
  // A highlight must be anchored: without an anchor the highlighted sentence cannot be verified.
  if (annotation.kind === "highlight" && annotation.locators.length === 0) {
    ctx.addIssue({ code: "custom", path: ["locators"], message: "a highlight must anchor to a verifiable range" })
  }
  // An anchored annotation must carry the quoted text, which is used on read to check that the anchor still points at
  // the same text. A whole-entry note has no anchor and no quote.
  if ((annotation.locators.length > 0) !== (annotation.quote !== null)) {
    ctx.addIssue({ code: "custom", path: ["quote"], message: "anchored annotations carry their quote; whole-entry notes carry none" })
  }
  // orphaned means the anchor cannot be resolved on the source version. A whole-entry annotation binds to the entry and
  // version, so resolution cannot fail.
  if (annotation.anchor_status === "orphaned" && annotation.locators.length === 0) {
    ctx.addIssue({ code: "custom", path: ["anchor_status"], message: "an annotation without locators cannot be orphaned" })
  }
  if (compareTimestamps(annotation.created_at, annotation.updated_at) > 0) {
    ctx.addIssue({ code: "custom", path: ["updated_at"], message: "an annotation cannot be edited before it was created" })
  }
  // The revision starts at 1 and increases by one per edit. An unedited annotation must not look edited.
  if (annotation.revision === 1 && compareTimestamps(annotation.created_at, annotation.updated_at) !== 0) {
    ctx.addIssue({ code: "custom", path: ["revision"], message: "an unedited annotation keeps its creation time" })
  }
})
