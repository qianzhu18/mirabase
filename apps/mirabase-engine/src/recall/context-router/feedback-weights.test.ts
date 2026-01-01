import { expect, test } from "vitest"

import type { Engine } from "../../engine.js"
import { cachedFeedbackMultipliers, cappedShares, clearFeedbackWeightCache, contextFeedbackWeightsEnabled, feedbackMultipliers, MAX_PRINCIPAL_SHARE, MIN_PACKS, type FeedbackPack } from "./feedback-weights.js"

/** A pack: how many items each source delivered and how many were used. */
function pack(served: Readonly<Record<string, number>>, used: Readonly<Record<string, number>>, options: { readonly ageDays?: number; readonly principal?: string } = {}): FeedbackPack {
  const citations: { citation_id: string; source: string }[] = []
  const usedIds: string[] = []
  for (const [source, count] of Object.entries(served)) {
    for (let index = 0; index < count; index += 1) {
      const id = `c${String(citations.length + 1)}`
      citations.push({ citation_id: id, source })
      if (index < (used[source] ?? 0)) usedIds.push(id)
    }
  }
  return { principal: options.principal ?? "p1", ageDays: options.ageDays ?? 0, citations, used: usedIds }
}

/** Spreads `count` packs evenly over `principals` principals. */
function spread(count: number, principals: number, make: (principal: string) => FeedbackPack): FeedbackPack[] {
  return Array.from({ length: count }, (_, index) => make(`p${String(index % principals)}`))
}

test("the flag defaults to off and rejects an invalid value", () => {
  expect(contextFeedbackWeightsEnabled({})).toBe(false)
  expect(contextFeedbackWeightsEnabled({ MIRABASE_CONTEXT_FEEDBACK_WEIGHTS: "on" })).toBe(true)
  expect(() => contextFeedbackWeightsEnabled({ MIRABASE_CONTEXT_FEEDBACK_WEIGHTS: "yes" })).toThrow(/MIRABASE_CONTEXT_FEEDBACK_WEIGHTS/u)
})

test("no multiplier exists with too few packs that have feedback", () => {
  expect(feedbackMultipliers(spread(MIN_PACKS - 1, 4, (principal) => pack({ knowledge: 4, memory: 2 }, { memory: 2 }, { principal })))).toEqual({})
})

test("when principals agree, a much-used source gets a multiplier above 1 and a little-used one below 1, all within 0.8–1.25", () => {
  const result = feedbackMultipliers(spread(40, 4, (principal) => pack({ knowledge: 5, memory: 2, changes: 3 }, { knowledge: 3, memory: 2 }, { principal })))
  expect(result.memory).toBe(1.25)
  expect(result.changes).toBe(0.8)
  expect(result.knowledge).toBeGreaterThan(0.8)
  expect(result.knowledge).toBeLessThan(1.25)
})

test("one principal cannot steer the tenant and moves at most a quarter of the range", () => {
  const alone = feedbackMultipliers(Array.from({ length: 200 }, () => pack({ knowledge: 5, memory: 2, changes: 3 }, { knowledge: 3, memory: 2 }, { principal: "loud" })))
  expect(alone.memory).toBeCloseTo(1 + MAX_PRINCIPAL_SHARE * 0.25, 3)
  expect(alone.changes).toBeCloseTo(1 - MAX_PRINCIPAL_SHARE * 0.2, 3)
  // One principal submits 190 packs and three others submit 10 each with the opposite signal: the loud one still counts
  // for a quarter.
  const loud = Array.from({ length: 190 }, () => pack({ knowledge: 4, changes: 4 }, { changes: 4 }, { principal: "loud" }))
  const quiet = spread(30, 3, (principal) => pack({ knowledge: 4, changes: 4 }, { knowledge: 4 }, { principal }))
  const mixed = feedbackMultipliers([...loud, ...quiet])
  expect(mixed.knowledge ?? 1).toBeGreaterThan(1)
})

test("share water-filling: each share is capped at a quarter, the excess goes to the others, and fewer than four principals sum to less than 1", () => {
  expect(cappedShares([190, 10, 10, 10])).toEqual([0.25, 0.25, 0.25, 0.25])
  expect(cappedShares([100])).toEqual([0.25])
  const many = cappedShares([5, 1, 1, 1, 1, 1, 1, 1])
  expect(many[0]).toBe(0.25)
  expect(many.reduce((sum, share) => sum + share, 0)).toBeCloseTo(1, 10)
})

test("a source that delivered too few items keeps a multiplier of 1", () => {
  const packs = spread(30, 4, (principal) => pack({ knowledge: 4 }, { knowledge: 2 }, { principal }))
  packs[0] = pack({ knowledge: 4, skills: 3 }, { knowledge: 2 }, { principal: "p0" })
  expect(feedbackMultipliers(packs).skills).toBeUndefined()
})

test("old feedback fades with the half-life, so a preference from long ago does not move the multipliers", () => {
  const recent = spread(30, 4, (principal) => pack({ knowledge: 4, memory: 4 }, { knowledge: 2, memory: 2 }, { principal }))
  const old = spread(30, 4, (principal) => pack({ knowledge: 4, memory: 4 }, { memory: 4 }, { principal, ageDays: 120 }))
  expect(feedbackMultipliers([...recent, ...old]).memory ?? 1).toBeLessThan(1.05)
})

test("unknown source names and tenants without feedback produce no multipliers", () => {
  expect(feedbackMultipliers(spread(30, 4, (principal) => pack({ bogus: 5 }, { bogus: 5 }, { principal })))).toEqual({})
  expect(feedbackMultipliers(spread(30, 4, (principal) => pack({ knowledge: 5 }, {}, { principal })))).toEqual({})
})

test("the request path does not wait for the database: an empty cache returns at once and each tenant starts one background refresh", async () => {
  clearFeedbackWeightCache()
  let transactions = 0
  let finish: (() => void) | undefined
  const hanging = new Promise<void>((resolve) => { finish = resolve })
  const db = {
    transaction: async () => {
      transactions += 1
      await hanging
      throw new Error("statement timeout")
    },
  } as unknown as Engine["db"]
  const started = performance.now()
  expect(cachedFeedbackMultipliers({ db }, "tenant-slow")).toBeUndefined()
  expect(cachedFeedbackMultipliers({ db }, "tenant-slow")).toBeUndefined()
  expect(performance.now() - started).toBeLessThan(50)
  expect(transactions).toBe(1)
  finish?.()
  await new Promise((resolve) => setTimeout(resolve, 10))
  // A failed read counts as no feedback and is cached: later requests get empty multipliers and no immediate retry.
  expect(cachedFeedbackMultipliers({ db }, "tenant-slow")).toEqual({})
  expect(transactions).toBe(1)
})
