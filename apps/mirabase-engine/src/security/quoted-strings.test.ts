import { describe, expect, test } from "vitest"

import { sanitizeStyledSnapshot } from "../adapters/styled-snapshot.js"
import { firstUnclosedQuote, neutralizeUnclosedQuotes, replaceQuoted } from "./quoted-strings.js"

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

const PIECES = ['"', "'", "\\", '\\"', "\\'", "/*", "*/", "a", "-", " ", "\n", "(", ")", "type(", "url(", "image-set(", "\\75 rl", "x", "\ue000"]
const sample = (seed: number): string => {
  const next = random(seed)
  let text = ""
  for (let index = 0; index < 30; index += 1) text += PIECES[Math.floor(next() * PIECES.length)] ?? ""
  return text
}

const PATTERNS: readonly RegExp[] = [
  /"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\/\*[\s\S]*?(?:\*\/|$)/g,
  /"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|(?:\\[\da-f]{1,6}\s?|\\[^\r\n\f]|[\w-])+/gi,
  /\btype\(\s*(?:"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*')\s*\)|"((?:\\[\s\S]|[^"\\])*)"|'((?:\\[\s\S]|[^'\\])*)'/gi,
  /"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\b(?:-webkit-)?image(?:-set)?\s*\(/gi,
]

describe("matches a direct regex replace exactly", () => {
  PATTERNS.forEach((pattern, index) => {
    test(`第 ${String(index + 1)} 条`, () => {
      let neutralized = 0
      for (let seed = 1; seed <= 20_000; seed += 1) {
        const text = sample(seed)
        if (neutralizeUnclosedQuotes(text, ['"', "'"]).text !== text) neutralized += 1
        const mark = (match: string, ...groups: (string | undefined)[]): string => `<${match}|${groups.slice(0, 2).map(String).join("|")}>`
        const expected = text.replace(pattern, (match: string, ...rest: unknown[]) => mark(match, ...rest.slice(0, rest.findIndex((value) => typeof value === "number")) as (string | undefined)[]))
        expect(replaceQuoted(text, ['"', "'"], pattern, mark), `seed ${String(seed)}: ${JSON.stringify(text)}`).toBe(expected)
      }
      // The differential is not vacuous: most samples do have unclosed quotes replaced.
      expect(neutralized).toBeGreaterThan(5_000)
    })
  })

  test("boundary: an escaped quote inside a closed string does not count", () => {
    expect(firstUnclosedQuote('"a\\"b" "c', '"')).toBe(7)
    // The last quote closes "b", but the string that starts at it never closes.
    expect(firstUnclosedQuote('"a" "b"', '"')).toBe(6)
    expect(firstUnclosedQuote("abc", '"')).toBe(-1)
    expect(firstUnclosedQuote('"a\\', '"')).toBe(0)
  })
})

describe("runs in linear time on adversarial input", () => {
  for (const pump of ['"\\', "'\\", '"', "/*", 'type("\\', 'image-set("\\']) {
    test(`${JSON.stringify(pump)} 重复到 1 MiB`, () => {
      const text = pump.repeat(Math.ceil((1024 * 1024) / pump.length))
      for (const pattern of PATTERNS) {
        const started = performance.now()
        replaceQuoted(text, ['"', "'"], pattern, (match) => match)
        // Linear takes tens of milliseconds here; quadratic would take minutes. The bound leaves room for a loaded machine.
        expect(performance.now() - started, String(pattern)).toBeLessThan(1500)
      }
    })
  }

  test("sanitizing a reading copy with an 80 KB style stays fast", () => {
    const html = `<html><head><style>${'"\\'.repeat(40_000)}</style></head><body><p>正文</p></body></html>`
    const started = performance.now()
    sanitizeStyledSnapshot(html)
    expect(performance.now() - started).toBeLessThan(500)
  })
})
