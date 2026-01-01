import { describe, expect, test } from "vitest"

import { ABSTAIN_ANSWER } from "./abstain.js"
import {
  ANSWER_OUTPUT_LANGUAGES,
  outputLanguageInstruction,
  resolveAnswerOutputLanguage,
} from "./answer-output-language.js"

describe("resolveAnswerOutputLanguage: only primary languages on the allow list", () => {
  test.each([
    ["en", "en"],
    ["EN", "en"],
    ["en-US", "en"],
    ["zh", "zh"],
    ["zh-Hans-CN", "zh"],
    ["ja", "ja"],
    ["ko-KR", "ko"],
    ["fr", "fr"],
    ["de-CH", "de"],
    ["es-419", "es"],
  ])("%s → %s", (value, expected) => {
    expect(resolveAnswerOutputLanguage(value)).toBe(expected)
  })

  test.each([undefined, "pt", "pt-BR", "ru", "und", "x-klingon"])("%j is not on the allow list and adds no language line", (value) => {
    expect(resolveAnswerOutputLanguage(value)).toBeUndefined()
  })

  test("the allow list has exactly these seven languages", () => {
    expect([...ANSWER_OUTPUT_LANGUAGES]).toEqual(["zh", "en", "ja", "ko", "fr", "de", "es"])
  })
})

describe("outputLanguageInstruction: one line that keeps the abstain sentence and citation labels", () => {
  test("the Chinese instruction is written in Chinese", () => {
    const line = outputLanguageInstruction("zh", "evidence")
    expect(line.startsWith("输出语言：用中文回答。")).toBe(true)
    expect(line).not.toContain("\n")
  })

  test.each([
    ["en", "English"],
    ["ja", "Japanese"],
    ["ko", "Korean"],
    ["fr", "French"],
    ["de", "German"],
    ["es", "Spanish"],
  ] as const)("%s → Answer in %s.", (code, name) => {
    const line = outputLanguageInstruction(code, "evidence")
    expect(line.startsWith(`Output language: Answer in ${name}.`)).toBe(true)
    expect(line).not.toContain("\n")
  })

  test.each(ANSWER_OUTPUT_LANGUAGES)("%s: quotes and titles keep the source language, [cN] stays as is, and the abstain sentence is not translated", (code) => {
    const line = outputLanguageInstruction(code, "evidence")
    expect(line).toContain("[c1]")
    // Abstain detection matches this sentence verbatim (`abstain.ts`): the language line must use the same constant and
    // must not let the model translate it.
    expect(line).toContain(ABSTAIN_ANSWER)
  })

  test.each(ANSWER_OUTPUT_LANGUAGES)("%s: page mode has no abstain sentence or labels, and the language line does not mention them", (code) => {
    const line = outputLanguageInstruction(code, "page")
    expect(line).not.toContain(ABSTAIN_ANSWER)
    expect(line).not.toContain("[c1]")
    expect(line).not.toContain("\n")
  })
})
