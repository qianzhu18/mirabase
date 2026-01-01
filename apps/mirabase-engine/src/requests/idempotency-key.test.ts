import { expect, test } from "vitest"

import { EngineError } from "../engine-error.js"
import { parseIdempotencyKey } from "./idempotency-key.js"

function expectInvalid(value: unknown): void {
  try {
    parseIdempotencyKey(value)
    throw new Error("expected Idempotency-Key validation to fail")
  } catch (error) {
    if (!(error instanceof EngineError)) throw error
    expect(error.code).toBe("validation_error")
    expect(error.status).toBe(422)
    expect(error.field).toBe("Idempotency-Key")
  }
}

test("normalizes a present Idempotency-Key with trim", () => {
  // Given: a visible ASCII key surrounded by transport whitespace.
  const raw = "  request-123\t"

  // When: the REST boundary parses the key.
  const parsed = parseIdempotencyKey(raw)

  // Then: only the normalized visible key crosses into command logic.
  expect(parsed).toBe("request-123")
})

test("rejects a missing Idempotency-Key", () => {
  // Given: a governance request without the required header.
  // When: the REST boundary parses the missing value.
  // Then: callers receive the stable typed 422 field error.
  expectInvalid(undefined)
})

test.each([
  ["blank", " \t\n"],
  ["internal whitespace", "request 123"],
  ["control character", "request\u0001"],
  ["non-ASCII", "request-☃"],
  ["too long", "x".repeat(513)],
] as const)("rejects %s Idempotency-Key values", (_label, value) => {
  // Given: a key outside the visible ASCII 1..512 character contract.
  // When: the REST boundary parses the invalid value.
  // Then: callers receive the stable typed 422 field error.
  expectInvalid(value)
})

test("accepts the 512-character Idempotency-Key boundary", () => {
  // Given: exactly the maximum number of visible ASCII characters.
  const raw = "x".repeat(512)

  // When: the REST boundary parses the key.
  const parsed = parseIdempotencyKey(raw)

  // Then: the boundary preserves the complete normalized value.
  expect(parsed).toBe(raw)
})

test("rejects Idempotency-Key when raw padding exceeds the 512-character boundary", () => {
  // Given: 513 raw ASCII characters that trim to an otherwise valid 512-character key.
  const raw = ` ${"x".repeat(512)}`

  // When: the REST header boundary parses the padded key.
  // Then: raw transport length wins over the shorter normalized value.
  expectInvalid(raw)
})
