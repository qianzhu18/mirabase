import { expect, test } from "vitest"

import { ECHOED_QUERY_KEY_MAX_CHARS, unknownQueryParameter } from "./unknown-query.js"

test("a key up to the cap is echoed whole", () => {
  const key = "k".repeat(ECHOED_QUERY_KEY_MAX_CHARS)
  expect(unknownQueryParameter(key, ["limit"]).message).toBe(`unknown query parameter "${key}"; this route accepts: limit`)
})

test("a longer key is cut at the cap with an ellipsis; field keeps the key as sent", () => {
  const key = "k".repeat(10_000)
  const error = unknownQueryParameter(key, [])
  expect(error.message).toBe(`unknown query parameter "${"k".repeat(ECHOED_QUERY_KEY_MAX_CHARS)}…"; this route takes no query parameters`)
  expect(error).toMatchObject({ code: "validation_error", status: 422, field: key })
})

test("the cut counts code points, so a character outside the BMP is never split", () => {
  // Each emoji is two UTF-16 units: a cut by units would end on a lone surrogate.
  const error = unknownQueryParameter("😀".repeat(ECHOED_QUERY_KEY_MAX_CHARS + 1), [])
  expect(error.message).toBe(`unknown query parameter "${"😀".repeat(ECHOED_QUERY_KEY_MAX_CHARS)}…"; this route takes no query parameters`)
  expect(error.message).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/u)
})
