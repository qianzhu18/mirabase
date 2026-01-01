import { expect, test } from "vitest"

import { planContext } from "../recall/context-router/plan.js"
import { answerBudgetTokens, DEFAULT_ANSWER_BUDGET_TOKENS } from "./config.js"

// The answer's default evidence budget is 2,500 (was 4,000); the candidate count stays that of 4,000.

test("answer budget: default 2,500, legacy 4,000, bounded values, anything else fails", () => {
  expect(answerBudgetTokens({})).toBe(DEFAULT_ANSWER_BUDGET_TOKENS)
  expect(DEFAULT_ANSWER_BUDGET_TOKENS).toBe(2_500)
  expect(answerBudgetTokens({ MIRABASE_DEVELOPER_ANSWER_BUDGET_TOKENS: "legacy" })).toBe(4_000)
  expect(answerBudgetTokens({ MIRABASE_DEVELOPER_ANSWER_BUDGET_TOKENS: "3000" })).toBe(3_000)
  for (const bad of ["0", "499", "16001", "lots"]) {
    expect(() => answerBudgetTokens({ MIRABASE_DEVELOPER_ANSWER_BUDGET_TOKENS: bad })).toThrow(/ANSWER_BUDGET_TOKENS/)
  }
})

test("a smaller budget with the old candidate basis keeps the candidate count", () => {
  const base = { task: "when is the release?", capabilities: { agentCaller: false }, allowedSpaces: ["col_a"] } as const
  const old = planContext({ ...base, budgetTokens: 4_000 })
  const smaller = planContext({ ...base, budgetTokens: 2_500, candidateBudgetTokens: 4_000 })
  expect(smaller.budgetTokens).toBe(2_500)
  expect(smaller.candidateCount).toBe(old.candidateCount)
  expect(planContext({ ...base, budgetTokens: 2_500 }).candidateCount).toBeLessThan(old.candidateCount)
})
