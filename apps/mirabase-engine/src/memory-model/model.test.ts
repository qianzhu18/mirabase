import { expect, test } from "vitest"
import { classificationState } from "./event-tags.js"
import { factProjectionText, MemoryFactLifecycleStatusSchema, MemoryFactValidFromSchema, ClaimModalitySchema } from "./facts.js"

test("classification applies only with a category and a confidence, and 0.6 is confirmed automatically", () => {
  expect(classificationState(false, 1)).toBeUndefined()
  expect(classificationState(true, null)).toBeUndefined()
  expect(classificationState(true, undefined)).toBeUndefined()
  expect(classificationState(true, 0.599)).toBe("needs_confirmation")
  expect(classificationState(true, 0.6)).toBe("auto")
})

test("domain validation keeps the value ranges of lifecycle, time and claim modality", () => {
  expect(MemoryFactLifecycleStatusSchema.safeParse("considered").success).toBe(true)
  expect(MemoryFactLifecycleStatusSchema.safeParse("unknown").success).toBe(false)
  expect(MemoryFactValidFromSchema.safeParse("2026-11-04T10:00:00+08:00").success).toBe(true)
  expect(MemoryFactValidFromSchema.safeParse("明天").success).toBe(false)
  expect(ClaimModalitySchema.safeParse("hypothetical").success).toBe(true)
  expect(ClaimModalitySchema.safeParse("certain").success).toBe(false)
})

test("fact projection keeps evidence in its original language, at most three passages after deduplication, and does not change the default lifecycle", () => {
  expect(factProjectionText({
    id: "fact", kind: "memory", statement: "Normalized statement",
    sources: [{ quote: " 原文 " }, { quote: "原文" }, { quote: "二" }, { quote: "三" }, { quote: "四" }],
  })).toBe("Normalized statement\nlifecycle: active\nsource: 原文\nsource: 二\nsource: 三")
})
