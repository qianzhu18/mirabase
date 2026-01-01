import { expect, test } from "vitest"

import { declaresCharset } from "./snapshot.js"

// `<meta[^>]+charset` must also match a meta whose attributes contain `<`. The scan is identical to the regex and
// linear.
test("matches /<meta[^>]+charset/i exactly", () => {
  const pieces = ["<meta", "<META ", " charset", "CHARSET=gbk", ">", "<", "a<b", '"', " ", "x", "\n", "<head>"]
  let state = 3
  const next = (): number => ((state = (state * 1103515245 + 12345) % 2147483648) / 2147483648)
  let declared = 0
  for (let index = 0; index < 50_000; index += 1) {
    let html = ""
    for (let piece = 0; piece < 10; piece += 1) html += pieces[Math.floor(next() * pieces.length)] ?? ""
    const expected = /<meta[^>]+charset/i.test(html)
    if (expected) declared += 1
    expect(declaresCharset(html), JSON.stringify(html)).toBe(expected)
  }
  expect(declared).toBeGreaterThan(5_000)
  expect(declaresCharset('<meta content="a<b" charset="gbk">')).toBe(true)
})

test("a long run of unclosed <meta is linear", () => {
  const html = "<meta ".repeat(500_000)
  const started = performance.now()
  expect(declaresCharset(html)).toBe(false)
  expect(performance.now() - started).toBeLessThan(200)
})
