import { expect, test } from "vitest"
import { MemoryContextRequestSchema } from "./memory-context-contract.js"

test("fusion query has a required purpose, bounded integer budget and no client-supplied identity or scope", () => {
  expect(MemoryContextRequestSchema.parse({ purpose: "assistant" })).toEqual({ purpose: "assistant" })
  expect(MemoryContextRequestSchema.parse({ purpose: "answer", budget_tokens: "2000", locale: "zh-CN" })).toMatchObject({ budget_tokens: 2000 })
  for (const invalid of [{}, { purpose: "unknown" }, { purpose: ["answer", "companion"] },
    ...[0, -1, 2001, 1.5, "", "NaN", ["1", "2"]].map(budget_tokens => ({ purpose: "answer", budget_tokens })),
    { purpose: "answer", principal_id: "other" }, { purpose: "answer", space_id: "other" }]) {
    expect(MemoryContextRequestSchema.safeParse(invalid).success).toBe(false)
  }
})
