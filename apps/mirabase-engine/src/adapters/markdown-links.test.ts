import { describe, expect, test } from "vitest"

import { replaceMarkdownLinks, type MarkdownLinkOptions } from "./markdown-links.js"

// Differential tests for the linear Markdown link scanner against the regexes it replaces.

function random(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
  }
}

const PIECES = ["[", "]", "(", ")", "![", "\\", "\\]", "\\[", "\\\\", "!", "a", " ", "\n", "\r", " ", "](", "[a](b)", "![i](u)", "x"]

function sample(seed: number): string {
  const next = random(seed)
  let text = ""
  for (let index = 0; index < 30; index += 1) text += PIECES[Math.floor(next() * PIECES.length)] ?? ""
  return text
}

const CASES: readonly (readonly [MarkdownLinkOptions["kind"], RegExp, string])[] = [
  ["plain", /\[([^\]]*)\]\([^)]*\)/g, "$1"],
  ["images", /!\[[^\]]*\]\([^)]*\)/g, " "],
  ["escaped", /(?<!\\)!?\[((?:\\.|[^\]\\])*)\]\([^)]*\)/g, "$1"],
]

describe("matches the replaced regexes exactly", () => {
  for (const [kind, pattern, replacement] of CASES) {
    test(kind, () => {
      let changed = 0
      for (let seed = 1; seed <= 20_000; seed += 1) {
        const text = sample(seed)
        const expected = text.replace(pattern, replacement)
        if (expected !== text) changed += 1
        const actual = replaceMarkdownLinks(text, { kind }, (label) => (replacement === " " ? " " : label))
        expect(actual, `seed ${String(seed)}: ${JSON.stringify(text)}`).toBe(expected)
      }
      expect(changed).toBeGreaterThan(2_000)
    })
  }
})

describe("runs in linear time on adversarial input", () => {
  for (const [kind] of CASES) {
    for (const pump of ["[", "![", "[a]", "[a](", "\\[", "[\\", "[\\\n"]) {
      test(`${kind}: ${JSON.stringify(pump)} 重复到 1 MiB`, () => {
        const text = pump.repeat(Math.ceil((1024 * 1024) / pump.length))
        const started = performance.now()
        replaceMarkdownLinks(text, { kind }, (label) => label)
        // Linear takes a few milliseconds here; quadratic would take minutes. The bound leaves room for a loaded machine.
        expect(performance.now() - started).toBeLessThan(500)
      })
    }
  }
})
