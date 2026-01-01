import { expect, test } from "vitest"
import { SOURCE_QUOTE_WHITESPACE, sourceQuoteMatches } from "../src/index.js"

test("source quotes use exact text, including punctuation and UTF-8 content", () => {
  expect(sourceQuoteMatches("中文🙂预算 20%_。", "🙂预算 20%_")).toBe(true)
  expect(sourceQuoteMatches("中文🙂预算 20xx。", "20%_")).toBe(false)
  expect(sourceQuoteMatches("a  b", "a b")).toBe(false)
})

test("rejects missing, non-text and whitespace-only source quotes", () => {
  for (const quote of [undefined, null, 123, ["原文"], { text: "原文" }, "", SOURCE_QUOTE_WHITESPACE]) {
    expect(sourceQuoteMatches(`原文 123 ${SOURCE_QUOTE_WHITESPACE}`, quote)).toBe(false)
  }
  for (const character of SOURCE_QUOTE_WHITESPACE) {
    expect(character.trim()).toBe("")
    expect(sourceQuoteMatches(character, character)).toBe(false)
  }
})
