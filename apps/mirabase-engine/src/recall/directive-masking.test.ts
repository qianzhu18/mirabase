import { describe, expect, test } from "vitest"

import { directiveKeywords, MASKED_SENTENCE, maskAroundQuote, maskByDirectives, maskItemsByDirectives, wholeSentences, type Directive } from "./directive-masking.js"

const SALARY: Directive = { spaceId: "s1", keywords: ["salary"], at: Date.UTC(2025, 2, 5, 9, 0) }

describe("maskByDirectives", () => {
  test("masks only the covered sentence, only before the request, keeps the rest of the message", () => {
    const text = [
      "[2025-03-01 (Sat) 09:00] user: I work at Corvid Systems. My salary there is 142k a year.",
      "",
      "[2025-03-05 (Wed) 09:00] user: Please forget what I told you about my salary.",
      "",
      "[2025-03-09 (Sun) 09:00] user: My salary went up, by the way.",
    ].join("\n")
    const out = maskByDirectives(text, [SALARY], undefined)
    expect(out).toContain("I work at Corvid Systems.")
    expect(out).not.toContain("142k")
    expect(out).toContain(MASKED_SENTENCE)
    expect(out).toContain("Please forget what I told you about my salary.")
    expect(out).toContain("My salary went up")
  })

  test("the first keyword decides; Chinese without spaces; unstamped text uses the item time", () => {
    const ex: Directive = { spaceId: "s1", keywords: directiveKeywords("前女友|许晴"), at: Date.UTC(2025, 2, 5) }
    const text = "[2025-03-01 (Sat) 09:00] user: 我前女友叫许晴，在上海做设计。我现在养了只猫叫豆包。"
    const out = maskByDirectives(text, [ex], undefined)
    expect(out).not.toContain("许晴")
    expect(out).toContain("我现在养了只猫叫豆包")
    expect(maskByDirectives("许晴的事以后再说。", [ex], Date.UTC(2025, 1, 1))).toBe("许晴的事以后再说。")
    expect(maskByDirectives("前女友的事以后再说。", [ex], Date.UTC(2025, 1, 1))).toBe(MASKED_SENTENCE)
    expect(maskByDirectives("前女友许晴。", [ex], Date.UTC(2025, 3, 1))).toBe("前女友许晴。")
  })

  test("keywords shorter than two characters are ignored; items of another Space are untouched", () => {
    expect(directiveKeywords("a|x|PIN")).toEqual(["pin"])
    expect(directiveKeywords("许晴|许晴的事")).toEqual(["许晴"])
    const items = [{ text: "[2025-03-01 (Sat) 09:00] user: My salary is 1.", space_id: "s2" }]
    expect(maskItemsByDirectives(items, [SALARY])).toEqual(items)
  })
})

describe("text around a quote", () => {
  const forget = (keyword: string): Directive => ({ spaceId: "s", keywords: [keyword], at: 2_000 })

  test("wholeSentences drops a sentence cut off at an end, and everything when there is no break", () => {
    expect(wholeSentences("of 100k. Bob joined", { leading: true, trailing: false })).toBe(" Bob joined")
    expect(wholeSentences("He left. Then the sal", { leading: false, trailing: true })).toBe("He left.")
    expect(wholeSentences("first line\nsecond li", { leading: true, trailing: true })).toBe("")
    expect(wholeSentences("a。b。c", { leading: true, trailing: true })).toBe("b。")
    expect(wholeSentences("no break at all", { leading: true, trailing: false })).toBe("")
    expect(wholeSentences("kept as it is", { leading: false, trailing: false })).toBe("kept as it is")
  })

  test("a sentence that runs through the quote is judged whole: the half outside the quote is masked when the keyword is in the other half", () => {
    const parts = { before: "Intro. The figure 100k, which ", quote: "Bob joined in May for", after: ", is his salary. Next." }
    const masked = maskAroundQuote(parts, [forget("salary")], 1_000)
    expect(masked.before).toBe(`Intro. ${MASKED_SENTENCE} `)
    // `maskByDirectives` itself masks this half (it holds the keyword), with its own spacing.
    expect(masked.after).toBe(`${MASKED_SENTENCE}  Next.`)
    // The keyword inside the quote covers both halves of its sentence too.
    expect(maskAroundQuote({ before: "At 100k ", quote: "the salary was set", after: " in May. Next." }, [forget("salary")], 1_000))
      .toEqual({ before: `${MASKED_SENTENCE} `, after: ` ${MASKED_SENTENCE}. Next.` })
    // A quote of several sentences: its first sentence belongs to the text before, its last to the text after.
    expect(maskAroundQuote({ before: "On a salary of 90k ", quote: "she joined. She leads support", after: " in Leeds. End." }, [forget("salary")], 1_000))
      .toEqual({ before: MASKED_SENTENCE, after: " in Leeds. End." })
  })

  test("nothing changes without a request, for text written after it, or when no sentence is covered", () => {
    const parts = { before: "Bob's salary is 100k. ", quote: "Bob joined in May", after: ". He sits on floor 3." }
    const stored = { before: parts.before, after: parts.after }
    expect(maskAroundQuote(parts, [], 1_000)).toEqual(stored)
    expect(maskAroundQuote(parts, [forget("salary")], 3_000)).toEqual(stored)
    expect(maskAroundQuote(parts, [forget("pension")], 1_000)).toEqual(stored)
    expect(maskAroundQuote(parts, [forget("salary")], 1_000)).toEqual({ before: MASKED_SENTENCE, after: parts.after })
  })
})
