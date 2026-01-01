import { expect, test } from "vitest"

import { EngineError } from "../engine-error.js"
import {
  parseCloudListQuery,
  parseCloudResourceId,
  parseCloudSourceType,
} from "./cloud-resource-input.js"

function query(values: Readonly<Record<string, string>>): Readonly<Record<string, readonly string[]>> {
  return Object.fromEntries(Object.entries(values).map(([key, value]) => [key, [value]]))
}

function thrownBy(action: () => unknown): EngineError | undefined {
  try {
    action()
  } catch (error) {
    if (error instanceof EngineError) return error
    throw error
  }
  return undefined
}

test("normalizes a Cloud resource id at the public boundary", () => {
  const parsed = parseCloudResourceId("  ent-valid  ", "entry_id")
  expect(parsed).toBe("ent-valid")
})

test("accepts a Cloud resource id at the 256-character boundary", () => {
  const value = "i".repeat(256)
  const parsed = parseCloudResourceId(value, "entry_id")
  expect(parsed).toBe(value)
})

test("counts Cloud resource id limits in Unicode code points", () => {
  // Given: IDs at and just beyond the 256-code-point public boundary.
  const boundary = "😀".repeat(256)
  const overlong = "😀".repeat(257)

  // When: the path boundary parses each ID.
  const parsed = parseCloudResourceId(boundary, "entry_id")
  const error = thrownBy(() => parseCloudResourceId(overlong, "entry_id"))

  // Then: surrogate pairs count as one character and only 257 code points fail.
  expect(parsed).toBe(boundary)
  expect(error).toMatchObject({ code: "validation_error", status: 422, field: "entry_id" })
})

test("rejects a padded Cloud resource id whose raw input exceeds the limit", () => {
  // Given: 257 raw code points that would become a valid 256-character ID after trim.
  const raw = ` ${"i".repeat(256)}`

  // When: the public path boundary parses the padded ID.
  const error = thrownBy(() => parseCloudResourceId(raw, "entry_id"))

  // Then: the raw transport value is rejected before normalization.
  expect(error).toMatchObject({ code: "validation_error", status: 422, field: "entry_id" })
})

test.each([
  { label: "blank", value: "  " },
  { label: "overlong", value: "i".repeat(257) },
])("rejects a $label Cloud resource id with its public field", ({ value }) => {
  const error = thrownBy(() => parseCloudResourceId(value, "version_id"))
  expect(error).toBeInstanceOf(EngineError)
  expect(error).toMatchObject({ code: "validation_error", status: 422, field: "version_id" })
})

test("normalizes a Cloud source type at the public boundary", () => {
  const parsed = parseCloudSourceType("  manual  ")
  expect(parsed).toBe("manual")
})

test("counts Cloud source type limits in Unicode code points", () => {
  // Given: source types at and just beyond the 128-code-point public boundary.
  const boundary = "😀".repeat(128)
  const overlong = "😀".repeat(129)

  // When: the query boundary parses each source type.
  const parsed = parseCloudSourceType(boundary)
  const error = thrownBy(() => parseCloudSourceType(overlong))

  // Then: 128 emoji are accepted and 129 are rejected.
  expect(parsed).toBe(boundary)
  expect(error).toMatchObject({ code: "validation_error", status: 422, field: "source_type" })
})

test.each([
  { label: "blank", value: "  " },
  { label: "overlong", value: "s".repeat(129) },
])("rejects a $label Cloud source type", ({ value }) => {
  const error = thrownBy(() => parseCloudSourceType(value))
  expect(error).toBeInstanceOf(EngineError)
  expect(error).toMatchObject({ code: "validation_error", status: 422, field: "source_type" })
})

test("defaults a Cloud list limit to twenty", () => {
  const parsed = parseCloudListQuery({}, "libraries")
  expect(parsed).toEqual({ limit: 20 })
})

test.each(["101", "1.5"])("rejects invalid Cloud list limit %s", (limit) => {
  const error = thrownBy(() => parseCloudListQuery(query({ limit }), "sources"))
  expect(error).toBeInstanceOf(EngineError)
  expect(error).toMatchObject({ code: "validation_error", status: 422, field: "limit" })
})

test("rejects repeated single-value Cloud list parameters", () => {
  const error = thrownBy(() => parseCloudListQuery({ limit: ["1", "2"] }, "sources"))
  expect(error).toBeInstanceOf(EngineError)
  expect(error).toMatchObject({ code: "validation_error", status: 422, field: "limit" })
})

test("normalizes every Entry list string filter once", () => {
  const raw = query({
    cursor: "  ent-cursor  ",
    space_id: "  lib-filter  ",
    source_type: "  manual  ",
    processing_status: "published",
  })

  const parsed = parseCloudListQuery(raw, "entries")
  expect(parsed).toEqual({
    limit: 20,
    cursor: "ent-cursor",
    spaceId: "lib-filter",
    sourceType: "manual",
    processingStatus: "published",
  })
})

test("retains enum validation for processing_status", () => {
  const error = thrownBy(() => parseCloudListQuery(query({ processing_status: "unknown" }), "entries"))
  expect(error).toBeInstanceOf(EngineError)
  expect(error).toMatchObject({ code: "validation_error", status: 422, field: "processing_status" })
})

test.each(["entries", "libraries", "sources"] as const)(
  "rejects unknown query parameters for %s lists",
  (kind) => {
    const error = thrownBy(() => parseCloudListQuery(query({ surprise: "true" }), kind))
    expect(error).toBeInstanceOf(EngineError)
    expect(error).toMatchObject({ code: "validation_error", status: 422, field: "surprise" })
  },
)
