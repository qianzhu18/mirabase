import { expect, test } from "vitest"

import { cloudInputString } from "./cloud-input-string.js"

test("normalizes an exactly bounded raw Cloud string", () => {
  // Given: five raw code points with removable boundary whitespace.
  const schema = cloudInputString(5, "trim", "nonempty")

  // When: the boundary parses the exact-limit input.
  const parsed = schema.parse(" abc ")

  // Then: the accepted value is normalized for downstream consumers.
  expect(parsed).toBe("abc")
})

test("rejects raw padding before trimming a Cloud string", () => {
  // Given: six raw code points that trim to a valid five-code-point value.
  const schema = cloudInputString(5, "trim", "nonempty")

  // When: the boundary parses the padded input.
  const parsed = schema.safeParse(" abcde")

  // Then: the raw maximum remains authoritative.
  expect(parsed.success).toBe(false)
})

test("rejects a normalized blank Cloud string", () => {
  // Given: bounded input containing only whitespace.
  const schema = cloudInputString(5, "trim", "nonempty")

  // When: normalization removes the whitespace.
  const parsed = schema.safeParse(" \t ")

  // Then: the normalized nonempty contract rejects it.
  expect(parsed.success).toBe(false)
})

test("counts bounded Cloud strings in Unicode code points", () => {
  // Given: preserved strings at and beyond a three-code-point boundary.
  const schema = cloudInputString(3, "preserve", "nonempty")

  // When: the boundary parses emoji represented by surrogate pairs.
  const boundary = schema.safeParse("😀😀😀")
  const overlong = schema.safeParse("😀😀😀😀")

  // Then: three code points pass and four fail regardless of UTF-16 width.
  expect(boundary.success).toBe(true)
  expect(overlong.success).toBe(false)
})

test("preserves whitespace for non-trim content", () => {
  // Given: plain content where whitespace is meaningful.
  const schema = cloudInputString(3, "preserve", "nonempty")

  // When: the boundary parses the content.
  const parsed = schema.parse("  ")

  // Then: it is neither trimmed nor treated as blank.
  expect(parsed).toBe("  ")
})

test("allows an empty bounded plain string when the contract permits it", () => {
  // Given: a description-style field with no minimum.
  const schema = cloudInputString(3, "preserve", "allow-empty")

  // When: the boundary parses an empty string.
  const parsed = schema.parse("")

  // Then: the empty value remains present.
  expect(parsed).toBe("")
})
