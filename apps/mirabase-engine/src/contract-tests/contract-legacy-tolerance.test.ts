import { describe, expect, test } from "vitest"

import {
  AnswerRequestSchema,
  CreateEntryRequestSchema,
  CreateRecallRequestSchema,
  RecallRequestSchema,
  TimeRangeSchema,
} from "../contract.js"

// Two halves of one contract:
//   1. Legacy routes (/v1/recalls, /v1/entries) no longer declare the dead options, but .loose() keeps existing clients
//      that still send them working: accepted and ignored, never 422.
//   2. New routes (/v1/recall, /v1/answer) are strict: the same keys return 422, so new callers cannot depend on dead
//      options.

describe("legacy routes tolerate removed options", () => {
  test("recall tolerates dead options (depth/ranking/…/stream/debug)", () => {
    const parsed = CreateRecallRequestSchema.safeParse({
      input: "问题",
      retrieval: { depth: 3, ranking: "rrf", include_related: true, budget_ms: 100, top_k: 5 },
      output: { stream: true, debug: true, max_tokens: 512, format: "text", citations: true },
    })
    expect(parsed.success).toBe(true)
  })

  test("recall tolerates the deprecated top-level policy and the removed filters of structured input", () => {
    const parsed = CreateRecallRequestSchema.safeParse({
      input: { query: "问题", filters: { collection: "notes" } },
      policy: { anything: true },
    })
    expect(parsed.success).toBe(true)
  })

  test("time_range declares from/to and still tolerates extra keys", () => {
    const parsed = CreateRecallRequestSchema.safeParse({
      input: "问题",
      scope: { time_range: { from: "2026-08-01", to: "2026-08-06", tz: "Asia/Shanghai" } },
    })
    expect(parsed.success).toBe(true)
  })

  test("entry tolerates the deprecated policy and dead options (priority/snapshot/indexing_hint)", () => {
    const parsed = CreateEntryRequestSchema.safeParse({
      input: { kind: "content", content: "正文" },
      policy: { acl: { owner: "me" }, retention: { days: 30 } },
      options: { dedupe: false, priority: 5, snapshot: true, indexing_hint: "fast" },
    })
    expect(parsed.success).toBe(true)
  })

  test("tolerance has limits: the strict top level still rejects undeclared keys", () => {
    const parsed = CreateEntryRequestSchema.safeParse({
      input: { kind: "content", content: "正文" },
      totally_unknown_top_level: 1,
    })
    expect(parsed.success).toBe(false)
  })
})

describe("new routes are strict: the same keys return 422 on the split endpoints", () => {
  test("the new retrieval rejects dead options", () => {
    expect(RecallRequestSchema.safeParse({ query: "q", retrieval: { depth: 3 } }).success).toBe(false)
    expect(AnswerRequestSchema.safeParse({ query: "q", retrieval: { budget_ms: 9 } }).success).toBe(false)
  })

  test("mode exists on neither new route", () => {
    expect(RecallRequestSchema.safeParse({ query: "q", mode: "retrieve" }).success).toBe(false)
    expect(AnswerRequestSchema.safeParse({ query: "q", mode: "answer" }).success).toBe(false)
  })

  test("TimeRangeSchema is strict and accepts only from/to", () => {
    expect(TimeRangeSchema.safeParse({ from: "2026-08-01", to: "2026-08-06" }).success).toBe(true)
    expect(TimeRangeSchema.safeParse({ from: "2026-08-01", tz: "x" }).success).toBe(false)
  })

  test("the open output object does not exist on new routes: evidence_ledger is an explicit boolean", () => {
    expect(AnswerRequestSchema.safeParse({ query: "q", include_evidence_ledger: true }).success).toBe(true)
    expect(AnswerRequestSchema.safeParse({ query: "q", output: { evidence_ledger: true } }).success).toBe(false)
  })
})
