import { expect, test } from "vitest"

import { parseFacts } from "./consolidation-facts.js"

test("unknown lifecycle status drops only the derived projection", () => {
  // Given: a structurally valid extraction batch with one invalid lifecycle value.
  const raw = JSON.stringify({
    memoryFacts: [
      { id: "f1", kind: "preference", statement: "喜欢深色模式", status: "whatever" },
    ],
  })

  // When: the provider output crosses the extraction boundary.
  const parsed = parseFacts(raw)

  // Then: the projection is isolated without corrupting the valid batch contract.
  expect(parsed.kind).toBe("success")
  if (parsed.kind !== "success") return
  expect(parsed.facts).toEqual([])
  expect(parsed.droppedCount).toBe(1)
})

test("invalid timezone projection does not invalidate its raw evidence batch", () => {
  // Given: a complete fact except for a masked, non-ISO validFrom value.
  const raw = JSON.stringify({
    memoryFacts: [
      { id: "invalid", kind: "experience", statement: "日期不完整", validFrom: "2023-02-XXT00:00:00Z" },
    ],
  })

  // When: the provider output crosses the extraction boundary.
  const parsed = parseFacts(raw)

  // Then: no invalid projection survives, while the batch remains successful.
  expect(parsed.kind).toBe("success")
  if (parsed.kind !== "success") return
  expect(parsed.facts).toEqual([])
  expect(parsed.droppedCount).toBe(1)
})

test("all-invalid fact fields remain projection failures rather than contract failures", () => {
  // Given: a valid memoryFacts array whose two items both violate the fact schema.
  const raw = JSON.stringify({ memoryFacts: [{ kind: "idea" }, { kind: "task" }] })

  // When: the provider output crosses the extraction boundary.
  const parsed = parseFacts(raw)

  // Then: both projections are counted and isolated without requesting a provider retry.
  expect(parsed.kind).toBe("success")
  if (parsed.kind !== "success") return
  expect(parsed.facts).toEqual([])
  expect(parsed.droppedCount).toBe(2)
})
