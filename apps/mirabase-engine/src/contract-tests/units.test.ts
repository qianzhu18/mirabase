import { describe, expect, test } from "vitest"
import { CreateEntryRequestSchema } from "../contract.js"

describe("contract", () => {
  test("accepts each input kind", () => {
    const inputs = [
      { kind: "content", content: "文本" },
      { kind: "url", url: "https://example.com" },
      { kind: "file", file_id: "fil_123" },
      { kind: "record", fields: { a: "b" } },
      { kind: "event", name: "deploy", payload: { env: "prod" } },
    ]
    for (const input of inputs) {
      expect(CreateEntryRequestSchema.safeParse({ input }).success).toBe(true)
    }
  })

  test("rejects unknown kinds and extra fields", () => {
    expect(CreateEntryRequestSchema.safeParse({ input: { kind: "video", url: "x" } }).success).toBe(false)
    expect(
      CreateEntryRequestSchema.safeParse({ input: { kind: "content", content: "x" }, extra: 1 }).success,
    ).toBe(false)
  })
})
