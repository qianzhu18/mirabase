import { describe, expect, test } from "vitest"

import {
  APPLICABILITY_CUES_SYSTEM_PROMPT, applicabilityCuesUserPrompt, MAX_APPLICABILITY_CUE_CHARS, MAX_APPLICABILITY_CUES,
  normalizeApplicabilityCues, parseApplicabilityCues,
} from "./applicability-cues.js"

describe("applicability cues", () => {
  test("the user prompt carries only the memory's kind and text", () => {
    expect(applicabilityCuesUserPrompt({ kind: "preference", text: "I drink my coffee black." })).toBe("Kind: preference\nMemory:\nI drink my coffee black.")
    expect(APPLICABILITY_CUES_SYSTEM_PROMPT).toContain("{\"cues\":")
  })

  test("normalizing collapses whitespace, strips control characters, drops duplicates and bounds length and count", () => {
    expect(normalizeApplicabilityCues(["  book a\n restaurant ", "Book a restaurant", "", "\u0007order\u0000food", "点外卖"])).toEqual(["book a restaurant", "order food", "点外卖"])
    expect(normalizeApplicabilityCues(["x".repeat(200)])[0]).toHaveLength(MAX_APPLICABILITY_CUE_CHARS)
    expect(normalizeApplicabilityCues(Array.from({ length: 40 }, (_unused, index) => `cue ${String(index)}`))).toHaveLength(MAX_APPLICABILITY_CUES)
  })

  test("cuts by characters, not UTF-16 units, so a cut never splits a character", () => {
    const [cue] = normalizeApplicabilityCues(["😀".repeat(100)])
    expect(Array.from(cue ?? "")).toHaveLength(MAX_APPLICABILITY_CUE_CHARS)
  })

  test("parses the reply object, also inside a code fence or text", () => {
    expect(parseApplicabilityCues("{\"cues\":[\"order takeout\",\"点外卖\"]}")).toEqual(["order takeout", "点外卖"])
    expect(parseApplicabilityCues("```json\n{\"cues\": [\"plan a trip\"]}\n```")).toEqual(["plan a trip"])
    expect(parseApplicabilityCues("{\"cues\":[]}")).toEqual([])
  })

  test("a reply that is not {cues: string[]} is a failure, not an empty list", () => {
    for (const reply of ["", "no json here", "{\"cues\":\"plan a trip\"}", "{\"cues\":[1,2]}", "{\"situations\":[]}", "{\"cues\":[\"a\"", "[\"a\"]"]) {
      expect(parseApplicabilityCues(reply), reply).toBeUndefined()
    }
  })
})
