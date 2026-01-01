import { describe, expect, test } from "vitest"

import { UpdateEntryRequestSchema } from "../contract.js"

const CONTENT = { kind: "content", content: "修订后的正文" } as const

describe("entry PATCH content update contract", () => {
  test("a legacy input-only content update cannot bypass the optimistic concurrency fields", () => {
    const request = { input: CONTENT }

    const parsed = UpdateEntryRequestSchema.safeParse(request)

    expect(parsed.success).toBe(false)
  })

  test("replace and correct both require base_version_id", () => {
    const requests = [
      { operation: "replace", input: CONTENT },
      { operation: "correct", reason: "修正事实", input: CONTENT },
    ]

    const results = requests.map((request) => UpdateEntryRequestSchema.safeParse(request))

    expect(results.map((result) => result.success)).toEqual([false, false])
  })

  test("correct requires a reason", () => {
    const request = { operation: "correct", base_version_id: "ver_base", input: CONTENT }

    const parsed = UpdateEntryRequestSchema.safeParse(request)

    expect(parsed.success).toBe(false)
  })

  test("replace and correct with a base version and a legacy metadata-only PATCH are all valid", () => {
    const requests = [
      { operation: "replace", base_version_id: "ver_base", input: CONTENT },
      { operation: "correct", base_version_id: "ver_base", reason: "修正事实", input: CONTENT },
      { source: { source_type: "note", collection_id: null } },
    ]

    const results = requests.map((request) => UpdateEntryRequestSchema.safeParse(request))

    expect(results.map((result) => result.success)).toEqual([true, true, true])
  })
})
