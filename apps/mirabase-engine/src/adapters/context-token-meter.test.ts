import { describe, expect, test } from "vitest"

import { createContextTokenMeter } from "./context-token-meter.js"
import { countContextTokens } from "./context-tokenizer.js"

// The meter has one requirement: its result equals a full recount exactly. Packing decisions depend on this number, so
// one token of difference can change a context pack. The tests therefore use seeded random text rather than hand-picked
// examples.

/** Seeded pseudo-random numbers (mulberry32), so a failure reproduces exactly. */
function random(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/**
 * Covers every character class of the tokenizer pattern, weighted toward error-prone cases: whitespace next to
 * newlines, quotes next to letters, contractions, supplementary-plane letters.
 */
const FRAGMENTS = [
  "a", "b", "Z", "the", "plan", "release", "é", "ß", "И", "中", "文", "记忆", "かな", "한",
  "0", "7", "42", "2026", "1234567",
  " ", " ", "  ", "\t", "\n", "\r\n", "\n\n", " \n ", "   \n",
  "\"", "'", "{", "}", "[", "]", ",", ":", ".", "-", "_", "/", "\\", "\\n", "\\\"", "…", "，", "。", "（", "）",
  "'s", "'ll", "'re", "'t", "'D", "it's", "we'll",
  "́", "‍", "😀", "👍🏽", "𠀀", "𠮷", "𐌰", "𝒜",
  "<|endoftext|>", "<|fim_prefix|>", "{\"entry_id\":\"ent_1\",\"text\":\"", "\"},{\"", "\":\"", "\"]", "[{\"",
]

function text(next: () => number, pieces: number): string {
  let out = ""
  for (let index = 0; index < pieces; index += 1) out += FRAGMENTS[Math.floor(next() * FRAGMENTS.length)] ?? ""
  return out
}

describe("createContextTokenMeter", () => {
  test.each([1, 2, 7, 64, 256])("a single count equals a full recount (checkpoint spacing %i)", (spacing) => {
    const next = random(20261112 + spacing)
    for (let round = 0; round < 600; round += 1) {
      const sample = text(next, 1 + Math.floor(next() * 400))
      expect(createContextTokenMeter(spacing)(sample), JSON.stringify(sample)).toBe(countContextTokens(sample))
    }
  })

  test.each([1, 3, 32, 256])("a count after an edit at any position equals a full recount (checkpoint spacing %i)", (spacing) => {
    const next = random(977 + spacing)
    for (let run = 0; run < 40; run += 1) {
      const meter = createContextTokenMeter(spacing)
      let current = text(next, 50 + Math.floor(next() * 300))
      for (let step = 0; step < 60; step += 1) {
        expect(meter(current), JSON.stringify(current)).toBe(countContextTokens(current))
        const at = Math.floor(next() * (current.length + 1))
        const kind = next()
        if (kind < 0.35) current += text(next, 1 + Math.floor(next() * 40))                            // append
        else if (kind < 0.5) current = current.slice(0, at)                                            // truncate
        else if (kind < 0.7) current = current.slice(0, at) + text(next, 1 + Math.floor(next() * 6)) + current.slice(at)   // insert in the middle
        else if (kind < 0.85) current = current.slice(0, at) + current.slice(at + 1 + Math.floor(next() * 5))              // delete a few in the middle
        else if (kind < 0.95) current = current.slice(0, at) + text(next, 1) + current.slice(at + 1)   // replace one character
        else current = text(next, 1 + Math.floor(next() * 200))                                        // replace with unrelated text
      }
    }
  })

  test("packing usage: every step equals a full recount as the array grows and the last item changes length", () => {
    const next = random(4242)
    const meter = createContextTokenMeter()
    const items: { entry_id: string; title: string; text: string; citation_id: string; flags: unknown[] }[] = []
    for (let index = 0; index < 120; index += 1) {
      const item = { entry_id: `ent_${index}`, title: text(next, 4), text: text(next, 30 + Math.floor(next() * 120)), citation_id: `c${index + 1}`, flags: [] }
      // Binary-search trimming when an item does not fit: try several lengths of the same item.
      for (const cut of [item.text.length, Math.floor(item.text.length / 2), Math.floor(item.text.length * 0.75)]) {
        const attempt = JSON.stringify([...items, { ...item, text: item.text.slice(0, cut) }])
        expect(meter(attempt)).toBe(countContextTokens(attempt))
      }
      items.push(item)
      // A later item occasionally adds a flag to an earlier one, so the prefix changes.
      if (index % 17 === 16) items[Math.floor(next() * items.length)]?.flags.push({ type: "conflict", citation_id: `c${index + 1}` })
    }
    const whole = JSON.stringify(items)
    expect(meter(whole)).toBe(countContextTokens(whole))
    // Feeding two kinds of text alternately to one meter stays correct.
    const other = JSON.stringify(items.slice(0, 3))
    expect(meter(other)).toBe(countContextTokens(other))
    expect(meter(whole)).toBe(countContextTokens(whole))
    expect(meter("")).toBe(0)
  })
})
