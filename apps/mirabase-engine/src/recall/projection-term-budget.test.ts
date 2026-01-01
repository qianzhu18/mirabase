import { expect, test } from "vitest"

import type { Engine } from "../engine.js"
import { episodeRelationProjectionBranch } from "./episode-relation-recall.js"
import { factProjectionBranch } from "./fact-projection-recall.js"

// The fact and relation projection branches share the 32-term budget; without it a 4,000-character query would yield
// thousands of terms, each matched with ILIKE against every row.

function capturingEngine(): { readonly engine: Engine; readonly tokenArrays: () => readonly (readonly string[])[] } {
  const calls: unknown[][] = []
  const engine = {
    tenant: "tenant-budget",
    db: {
      query: (_sql: string, params: unknown[] = []) => {
        calls.push(params)
        return Promise.resolve({ rows: [], rowCount: 0 })
      },
    },
  } as unknown as Engine
  const tokenArrays = () => calls.flatMap((params) =>
    params.filter((param): param is string[] => Array.isArray(param) && param.every((item) => typeof item === "string"))
      .filter((param) => param.length > 1 && param.some((item) => item.length === 2)))
  return { engine, tokenArrays }
}

const LONG_QUERY = Array.from({ length: 2_000 }, (_, index) => String.fromCodePoint(0x4e00 + index)).join("")
const FILTER = { tenant: "tenant-budget", tiers: ["knowledge"] }

test("fact projection matches at most the shared 32-term budget", async () => {
  const { engine, tokenArrays } = capturingEngine()
  await factProjectionBranch(engine, LONG_QUERY, FILTER, "memory-facts", 10)
  const arrays = tokenArrays()
  expect(arrays.length).toBeGreaterThan(0)
  for (const tokens of arrays) expect(tokens.length).toBeLessThanOrEqual(32)
})

test("relation projection matches at most the shared 32-term budget", async () => {
  const { engine, tokenArrays } = capturingEngine()
  await episodeRelationProjectionBranch(engine, LONG_QUERY, FILTER, 10)
  const arrays = tokenArrays()
  expect(arrays.length).toBeGreaterThan(0)
  for (const tokens of arrays) expect(tokens.length).toBeLessThanOrEqual(32)
})

test("the current question keeps its budget ahead of conversation history", async () => {
  const { engine, tokenArrays } = capturingEngine()
  await factProjectionBranch(engine, "预算", FILTER, "memory-facts", 10, LONG_QUERY)
  expect(tokenArrays()[0]?.[0]).toBe("预算")
})
