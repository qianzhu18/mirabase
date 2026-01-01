import { expect, test } from "vitest"

import {
  KNOWLEDGE_COUNT_CAP, cappedCount, codePointRange, evidenceId, foldIndependentSources, hasFigure, independentCount, knowledgeItemId,
  parseKnowledgeItemId, quoteHashOf, sourceKindOf, statedDateOf, type FoldingSource,
} from "./model.js"

// The pure rules of the knowledge layer. The reads that use
// them are tested against real routes in `developer-api/knowledge-map.test.ts`.

const source = (id: string, extra: Partial<Omit<FoldingSource, "id">> = {}): FoldingSource => ({ id, sha: null, supersededBy: null, copyOf: null, ...extra })

test("independent sources: identical bytes, a copy and its origin, and a superseded chain each count once (§7.3)", () => {
  const folded = foldIndependentSources([
    source("a", { sha: "s1" }), source("b", { sha: "s1" }), source("c", { sha: "s1" }),
    // An edited copy: other bytes, still the same source as its origin.
    source("d", { sha: "s2", copyOf: "a" }),
    // v1 → v2 → v3 of a document kept as three entries.
    source("e", { sha: "s3", supersededBy: "f" }), source("f", { sha: "s4", supersededBy: "g" }), source("g", { sha: "s5" }),
    source("h", { sha: "s6" }), source("i"),
  ])
  expect(Object.fromEntries(folded)).toEqual({ a: "a", b: "a", c: "a", d: "a", e: "e", f: "e", g: "e", h: "h", i: "i" })
  expect(independentCount(["a", "b", "c", "d"], folded)).toBe(1)
  expect(independentCount(["a", "e", "g", "h", "i"], folded)).toBe(4)
  expect(independentCount([], folded)).toBe(0)
})

test("independent sources: only what is passed in takes part, so an unreadable origin or successor changes no count", () => {
  // The caller reads two copies of an origin it cannot read: they are not joined through it.
  const copies = foldIndependentSources([source("b", { sha: "s1", copyOf: "hidden" }), source("c", { sha: "s2", copyOf: "hidden" })])
  expect(independentCount(["b", "c"], copies)).toBe(2)
  // A document superseded by one the caller cannot read stays a source of its own.
  const superseded = foldIndependentSources([source("e", { supersededBy: "hidden" }), source("h")])
  expect(independentCount(["e", "h"], superseded)).toBe(2)
  // Entries without a current version (no sha) are never folded together.
  expect(independentCount(["x", "y"], foldIndependentSources([source("x"), source("y")]))).toBe(2)
  // An id that was not folded counts as itself.
  expect(independentCount(["a", "zz"], foldIndependentSources([source("a")]))).toBe(2)
})

test("stated date: the day of valid_from only when the quote names that day (§7.2)", () => {
  expect(statedDateOf("2026-10-03T00:00:00Z", "Releases ship on 2026-10-03")).toBe("2026-10-03")
  expect(statedDateOf("2026-10-03T00:00:00Z", "自 2026 年 10 月 3 日起生效")).toBe("2026-10-03")
  // valid_from fell back to the write time: the quote names no day, or another day.
  expect(statedDateOf("2026-11-30T08:00:00Z", "The cart cache TTL is 300 seconds")).toBeUndefined()
  expect(statedDateOf("2026-11-30T08:00:00Z", "Releases ship on 2026-10-03")).toBeUndefined()
  expect(statedDateOf(null, "Releases ship on 2026-10-03")).toBeUndefined()
  expect(statedDateOf("2026-10-03T00:00:00Z", undefined)).toBeUndefined()
  expect(statedDateOf("2026-10-03T00:00:00Z", "")).toBeUndefined()
  expect(statedDateOf("not a date", "not a date")).toBeUndefined()
})

test("figures: an Arabic numeral, or a Chinese numeral with a counter", () => {
  for (const text of ["TTL is 300 seconds", "上限为 5 个", "保留三天", "预算两千元", "一百人", "٣ عناصر"]) expect(hasFigure(text), text).toBe(true)
  for (const text of ["Deploys run on Tuesdays", "发布由值班工程师执行", "一起评审", ""]) expect(hasFigure(text), text).toBe(false)
})

test("item ids: what the layer issues parses back; anything else is not an id", () => {
  const ids = [
    { type: "fact", memoryId: "distill:ent_a1:ttl" }, { type: "fact", memoryId: "distill:ent_a1:a:b c" },
    { type: "table", entryId: "ent_a1", sheet: 0 }, { type: "table", entryId: "ent-a_1", sheet: 12 },
    { type: "attention", kind: "duplicate", entryId: "ent_a1" }, { type: "attention", kind: "not_extracted", entryId: "ent_a1" },
  ] as const
  for (const id of ids) expect(parseKnowledgeItemId(knowledgeItemId(id))).toEqual(id)
  for (const raw of [
    "", "weird", "fact:", "fact:mem_1", "fact:distill:ent_a1:", "fact:distill::x", "table:ent_a1", "table:ent_a1:-1", "table:ent_a1:01",
    "table:ent_a1:1000", "table:ent a:0", "table:ent_a1:0:0", "attention:conflict:ent_a1", "attention:failed:", "attention:failed:a/b",
    "topic:kt_1", `fact:distill:ent_a1:${"x".repeat(600)}`,
  ]) expect(parseKnowledgeItemId(raw), raw).toBeUndefined()
})

test("evidence id: fixed by the entry and the quote, independent of the version", () => {
  const hash = quoteHashOf("The cart cache TTL is 300 seconds")
  const id = evidenceId("ent_a1", hash)
  expect(id).toMatch(/^ev_[0-9a-f]{24}$/u)
  expect(evidenceId("ent_a1", hash)).toBe(id)
  expect(evidenceId("ent_a2", hash)).not.toBe(id)
  expect(evidenceId("ent_a1", quoteHashOf("The cart cache TTL is 301 seconds"))).not.toBe(id)
  // The separator keeps (entry, hash) pairs apart.
  expect(evidenceId("ent_a", `1${hash}`)).not.toBe(evidenceId("ent_a1", hash))
})

test("code-point offsets of a UTF-8 byte range, for multi-byte text and astral characters", () => {
  const text = "缓存 TTL 为 300 秒 🚀。Releases ship on 2026-10-03."
  const range = (quote: string): { start: number; end: number } | undefined => {
    const at = text.indexOf(quote)
    const byteStart = Buffer.byteLength(text.slice(0, at), "utf8")
    return codePointRange(text, byteStart, byteStart + Buffer.byteLength(quote, "utf8"))
  }
  for (const quote of ["缓存 TTL 为 300 秒", "🚀", "Releases ship on 2026-10-03", ".", text]) {
    const found = range(quote)
    expect(found, quote).toBeDefined()
    expect([...text].slice(found?.start, found?.end).join(""), quote).toBe(quote)
  }
  expect(codePointRange(text, 0, 0)).toEqual({ start: 0, end: 0 })
  const bytes = Buffer.byteLength(text, "utf8")
  expect(codePointRange(text, bytes, bytes)).toEqual({ start: [...text].length, end: [...text].length })
  // A range that cuts a character, runs backwards or past the end has no offsets.
  expect(codePointRange(text, 1, 3)).toBeUndefined()
  expect(codePointRange(text, 0, 2)).toBeUndefined()
  expect(codePointRange(text, 6, 3)).toBeUndefined()
  expect(codePointRange(text, -1, 3)).toBeUndefined()
  expect(codePointRange(text, 0, bytes + 1)).toBeUndefined()
})

test("source kinds: the map's distribution", () => {
  const kind = (sourceType: string, mediaType: string | null, path: string | null = null, hasTable = false): string => sourceKindOf({ sourceType, mediaType, path, hasTable })
  expect(kind("web", "text/html")).toBe("web_page")
  expect(kind("note", "text/plain")).toBe("text")
  expect(kind("file", "text/markdown")).toBe("document")
  expect(kind("file", null)).toBe("document")
  expect(kind("file", "text/csv")).toBe("table")
  expect(kind("file", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")).toBe("table")
  expect(kind("file", "application/octet-stream", "/a/b.XLSX")).toBe("table")
  expect(kind("file", "text/markdown", null, true)).toBe("table")
  expect(kind("file", "application/pdf")).toBe("pdf")
  expect(kind("file", "application/vnd.openxmlformats-officedocument.presentationml.presentation")).toBe("slides")
  expect(kind("file", "image/png")).toBe("image")
  expect(kind("file", "audio/mpeg")).toBe("audio")
  expect(kind("file", "video/mp4")).toBe("video")
})

test("counts are exact up to the cap", () => {
  expect(cappedCount(0)).toEqual({ value: 0, capped: false })
  expect(cappedCount(KNOWLEDGE_COUNT_CAP)).toEqual({ value: KNOWLEDGE_COUNT_CAP, capped: false })
  expect(cappedCount(KNOWLEDGE_COUNT_CAP + 1)).toEqual({ value: KNOWLEDGE_COUNT_CAP, capped: true })
})
