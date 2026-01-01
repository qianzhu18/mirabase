import { afterEach, expect, test } from "vitest"

import {
  CONTEXT_TOKEN_MEMO_CAPACITY, CONTEXT_TOKEN_PIECE_CAPACITY, clearContextTokenMemo, countContextTokens, countContextTokensMemoized, countContextTokensUncached,
} from "./context-tokenizer.js"

afterEach(() => { clearContextTokenMemo() })

test("memoized counts equal fresh counts for Chinese and English text, emoji, special-token literals and varied lengths", () => {
  let state = 20261116
  const random = (): number => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 2 ** 32 }
  const fragments = ["Release notes for the API. ", "预算要在周五之前定下来。", "🧑🏽‍💻 shipped v2.3.1! ", "<|endoftext|> 是普通文字。", "{\"text\":\"a\\nb\"}", "مرحبا بالعالم. "]
  const texts = Array.from({ length: 200 }, () => Array.from({ length: 1 + Math.floor(random() * 80) }, () => fragments[Math.floor(random() * fragments.length)]).join(""))
  for (const round of [1, 2]) {
    for (const text of texts) expect(countContextTokensMemoized(text), `round ${String(round)}`).toBe(countContextTokens(text))
  }
})

test("old entries are evicted beyond capacity and counts stay correct", () => {
  const text = (index: number): string => `${"第一段很长的文字，用来超过不走缓存的那个长度。".repeat(12)}${String(index)}`
  for (let index = 0; index < CONTEXT_TOKEN_MEMO_CAPACITY + 50; index += 1) countContextTokensMemoized(text(index))
  expect(countContextTokensMemoized(text(0))).toBe(countContextTokens(text(0)))
  expect(countContextTokensMemoized(text(CONTEXT_TOKEN_MEMO_CAPACITY + 49))).toBe(countContextTokens(text(CONTEXT_TOKEN_MEMO_CAPACITY + 49)))
})

test("per-piece cached counts equal uncached counts for random slices, whitespace layouts and long pieces", () => {
  let state = 20261117
  const random = (): number => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 2 ** 32 }
  const atoms = [
    "Release", " notes", "don't", "we'll", "IT'S", " ", "  ", "   ", "\n", "\r\n", "\n\n ", " \n", "\t", "1", "2024", "12345678", ".", ",", "!?", "——", "……", "「", "」",
    "预算要在周五之前定下来", "检索的重排模型是什么", "的", "，", "。", "🧑🏽‍💻", "😀", "<|endoftext|>", "<|fim_prefix|>", "{\"text\":\"a\\nb\"}", "مرحبا", "naïve", "ｆｕｌｌ", "_", "v2.3.1", " ", "　",
  ]
  // Pieces longer than the memo limit (512 characters) are slow to check against the library, so only a few rounds
  // include them.
  const long = ["a".repeat(513), "漢".repeat(300), " ".repeat(600)]
  for (let round = 0; round < 3_000; round += 1) {
    const parts = Array.from({ length: Math.floor(random() * 40) }, () => atoms[Math.floor(random() * atoms.length)])
    if (round % 100 === 0) parts.splice(Math.floor(random() * (parts.length + 1)), 0, long[(round / 100) % long.length] ?? "")
    const text = parts.join("")
    // Cut at a random position: a piece may be split, and cached pieces must not affect either half.
    const cut = Math.floor(random() * (text.length + 1))
    for (const part of [text, text.slice(0, cut), text.slice(cut)]) expect(countContextTokens(part), JSON.stringify(part)).toBe(countContextTokensUncached(part))
  }
})

test("old pieces are evicted beyond the piece cache capacity and counts stay correct", () => {
  for (let index = 0; index < CONTEXT_TOKEN_PIECE_CAPACITY + 200; index += 1) countContextTokens(`w${String(index)}x`)
  for (const text of ["w0x w1x", `w${String(CONTEXT_TOKEN_PIECE_CAPACITY + 199)}x 之后`]) expect(countContextTokens(text)).toBe(countContextTokensUncached(text))
})

// Piece length is set by user content. The library's merge is quadratic on long pieces and would block every request in
// the process.
test("counting long pieces is near-linear and equals the library", () => {
  const cases = ["中".repeat(20_000), " ".repeat(20_000), "!".repeat(20_000), "a".repeat(20_000), `x${"\n".repeat(20_000)}y`, "🌱".repeat(5_000)]
  const started = performance.now()
  const counts = cases.map((text) => countContextTokens(text))
  expect(performance.now() - started).toBeLessThan(1_000)
  for (const [index, text] of cases.entries()) {
    const short = text.slice(0, 1_200)
    expect(countContextTokens(short), `case ${index}`).toBe(countContextTokensUncached(short))
    expect(counts[index]).toBeGreaterThan(0)
  }
})

test("counts equal the library on random text: merge order and leftmost pair on equal rank", () => {
  const alphabet = ["a", "b", "e", "t", "h", " ", "  ", "\n", "中", "文", "的", "1", "23", "!", "。", "🌱", "'s", "ing", "\t", "é"]
  let state = 7
  const next = (): number => { state = (state * 1_103_515_245 + 12_345) % 2_147_483_648; return state / 2_147_483_648 }
  for (let round = 0; round < 400; round += 1) {
    let text = ""
    const length = 1 + Math.floor(next() * 120)
    for (let index = 0; index < length; index += 1) text += alphabet[Math.floor(next() * alphabet.length)]
    clearContextTokenMemo()
    expect(countContextTokens(text), JSON.stringify(text)).toBe(countContextTokensUncached(text))
  }
})
