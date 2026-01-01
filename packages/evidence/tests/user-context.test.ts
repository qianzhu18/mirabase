import { expect, test } from "vitest"
import { UserContextItemSchema } from "../src/index.js"

const manual = {
  id: "ctx_1", statement: "我更喜欢保留原始资料，再整理自己的判断。",
  scope: "space:spc_1", source_kind: "manual", source_annotation_ids: [],
  valid_at: null, invalid_at: null, created_at: "2026-09-07T12:00:00Z",
  expired_at: null, status: "active", superseded_by: null,
}

test("manual context may have no annotation, but its scope and provenance are explicit", () => {
  expect(UserContextItemSchema.parse(manual)).toEqual(manual)
  expect(UserContextItemSchema.parse({ ...manual, scope: "global" }).scope).toBe("global")
  for (const patch of [
    { scope: undefined }, { scope: "space:" }, { source_kind: "ai_guessed" },
    { statement: "\u3000\n" }, { source_annotation_ids: undefined },
  ]) expect(UserContextItemSchema.safeParse({ ...manual, ...patch }).success).toBe(false)
})

test("annotation and confirmed suggestions require traceable distinct annotation IDs", () => {
  const annotation = { ...manual, source_kind: "annotation", source_annotation_ids: ["ann_1", "ann_2"] }
  expect(UserContextItemSchema.parse(annotation)).toEqual(annotation)
  for (const source_kind of ["annotation", "confirmed_suggestion"]) {
    const item = { ...annotation, source_kind, ...(source_kind === "confirmed_suggestion" ? { confidence: 1 } : {}) }
    expect(UserContextItemSchema.parse(item)).toEqual(item)
    for (const source_annotation_ids of [[], ["ann_1", "ann_1"], [" "], ["ann_1\u0000"]]) {
      expect(UserContextItemSchema.safeParse({ ...item, source_annotation_ids }).success).toBe(false)
    }
  }
})

test("confidence represents completed user confirmation only for confirmed suggestions", () => {
  const suggestion = { ...manual, source_kind: "confirmed_suggestion", source_annotation_ids: ["ann_1"] }
  expect(UserContextItemSchema.safeParse(suggestion).success).toBe(false)
  for (const confidence of [0, 0.8, null, "1", true]) {
    expect(UserContextItemSchema.safeParse({ ...suggestion, confidence }).success).toBe(false)
  }
  for (const source_kind of ["manual", "annotation"]) {
    expect(UserContextItemSchema.safeParse({ ...suggestion, source_kind, confidence: 1 }).success).toBe(false)
  }
})

test("retired records retain their statement, close system time, and only supersession names a successor", () => {
  const expired_at = "2026-09-07T12:10:00Z"
  for (const item of [
    { ...manual, status: "retracted", expired_at },
    { ...manual, status: "superseded", expired_at, superseded_by: "ctx_2" },
  ]) expect(UserContextItemSchema.parse(item)).toEqual(item)
  for (const patch of [
    { expired_at }, { superseded_by: "ctx_2" },
    { status: "retracted" }, { status: "retracted", expired_at, superseded_by: "ctx_2" },
    { status: "superseded", expired_at },
    { status: "superseded", expired_at, superseded_by: "ctx_1" },
  ]) expect(UserContextItemSchema.safeParse({ ...manual, ...patch }).success).toBe(false)
})

test("world validity and recording time are independent ordered intervals", () => {
  const item = {
    ...manual, valid_at: "2020-01-01T00:00:00Z", invalid_at: "2030-01-01T00:00:00Z",
    status: "retracted", expired_at: "2026-09-07T12:10:00Z",
  }
  expect(UserContextItemSchema.parse(item)).toEqual(item)
  expect(UserContextItemSchema.parse({ ...manual, valid_at: null, invalid_at: item.invalid_at }).valid_at).toBeNull()
  for (const patch of [
    { valid_at: item.invalid_at }, { invalid_at: "2019-12-31T23:59:59Z" },
    { expired_at: "2026-09-07T11:59:59Z" },
  ]) expect(UserContextItemSchema.safeParse({ ...item, ...patch }).success).toBe(false)
})

test("timestamp order respects UTC offsets and submillisecond PostgreSQL precision", () => {
  expect(UserContextItemSchema.safeParse({
    ...manual, valid_at: "2026-09-07T20:00:00+08:00", invalid_at: "2026-09-07T12:00:00Z",
  }).success).toBe(false)
  expect(UserContextItemSchema.safeParse({
    ...manual, valid_at: "2026-09-07T20:00:00.000001+08:00", invalid_at: "2026-09-07T12:00:00.000002Z",
  }).success).toBe(true)
  expect(UserContextItemSchema.safeParse({
    ...manual, status: "retracted", created_at: "2026-09-07T20:00:00.000002+08:00", expired_at: "2026-09-07T12:00:00.000001Z",
  }).success).toBe(false)
})

test.each([
  { scope: "space: spc_1" }, { scope: "space:spc_1\n" }, { id: "" },
  { source_annotation_ids: ["ann_1", "ann_1"] }, { created_at: "yesterday" },
  { status: "proposed" }, { confidence: 0.9 }, { author: "self-reported" },
  { confirmed: true }, { source_entry_ids: ["ent_1"] },
])("rejects invalid identities, inferred fields and unconfirmed states: %j", (patch) => {
  expect(UserContextItemSchema.safeParse({ ...manual, ...patch }).success).toBe(false)
})
