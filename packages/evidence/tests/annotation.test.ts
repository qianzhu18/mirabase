import { expect, test } from "vitest"
import { AnnotationSchema } from "../src/index.js"

const highlight = {
  id: "ann_1", space_id: "spc_1", entry_id: "ent_1", version_id: "ver_1",
  kind: "highlight", body: null,
  locators: [{ type: "text-offset", start: 12, end: 48 }],
  quote: "AI 产品应该保持明确的工具结构。",
  source_content_hash: "sha256:abc", anchor_status: "resolved",
  author_principal_id: "prn_1",
  created_at: "2026-09-10T02:00:00Z", updated_at: "2026-09-10T02:00:00Z", revision: 1,
}

const wholeEntryNote = {
  ...highlight, id: "ann_2", kind: "note",
  body: "我不赞成这种 everything-in-chat。", locators: [], quote: null,
}

test("a highlight anchors to a range and carries the quote that range covers", () => {
  expect(AnnotationSchema.parse(highlight)).toEqual(highlight)
})

test("a whole-entry note needs no range, but still names one explicit version", () => {
  expect(AnnotationSchema.parse(wholeEntryNote)).toEqual(wholeEntryNote)
  expect(wholeEntryNote.version_id).toBe("ver_1")
})

test("a note without the user's own words is rejected", () => {
  for (const body of [null, "", "   "]) {
    expect(AnnotationSchema.safeParse({ ...wholeEntryNote, body }).success).toBe(false)
  }
})

test("a highlight without an anchor is rejected", () => {
  expect(AnnotationSchema.safeParse({ ...highlight, locators: [], quote: null }).success).toBe(false)
})

test("quote presence follows anchor presence in both directions", () => {
  expect(AnnotationSchema.safeParse({ ...highlight, quote: null }).success).toBe(false)
  expect(AnnotationSchema.safeParse({ ...wholeEntryNote, quote: "凭空的片段" }).success).toBe(false)
})

test("only an anchored annotation can be orphaned", () => {
  expect(AnnotationSchema.parse({ ...highlight, anchor_status: "orphaned" }).anchor_status).toBe("orphaned")
  expect(AnnotationSchema.safeParse({ ...wholeEntryNote, anchor_status: "orphaned" }).success).toBe(false)
})

test("an unedited annotation keeps its creation time; an edited one raises its revision", () => {
  expect(AnnotationSchema.safeParse({ ...highlight, updated_at: "2026-09-10T03:00:00Z" }).success).toBe(false)
  const edited = { ...highlight, updated_at: "2026-09-10T03:00:00Z", revision: 2 }
  expect(AnnotationSchema.parse(edited).revision).toBe(2)
  expect(AnnotationSchema.safeParse({ ...highlight, revision: 0 }).success).toBe(false)
})

test("an annotation cannot be edited before it was created", () => {
  expect(AnnotationSchema.safeParse({
    ...highlight, created_at: "2026-09-10T04:00:00Z", updated_at: "2026-09-10T02:00:00Z", revision: 2,
  }).success).toBe(false)
})

test("microsecond order survives the edit-before-creation check", () => {
  // Date drops microseconds, so the fractional part is compared separately.
  expect(AnnotationSchema.safeParse({
    ...highlight,
    created_at: "2026-09-10T02:00:00.000002Z", updated_at: "2026-09-10T02:00:00.000001Z", revision: 2,
  }).success).toBe(false)
})

test("the record refuses unknown fields, so a stale writer cannot smuggle one in", () => {
  expect(AnnotationSchema.safeParse({ ...highlight, note: "旧 highlight 的兼职字段" }).success).toBe(false)
})

test("identity fields reject blank and control characters", () => {
  for (const key of ["id", "space_id", "entry_id", "version_id", "author_principal_id"]) {
    expect(AnnotationSchema.safeParse({ ...highlight, [key]: "" }).success).toBe(false)
    expect(AnnotationSchema.safeParse({ ...highlight, [key]: "has space" }).success).toBe(false)
  }
})
