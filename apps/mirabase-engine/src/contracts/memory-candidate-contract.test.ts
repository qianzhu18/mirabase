import { expect, test } from "vitest"

import {
  ConfirmMemoryCandidateRequestSchema,
  CreateMemoryCandidateRequestSchema,
} from "./memory-candidate-contract.js"

const BASE_CREATE = {
  title: "Candidate",
  content: "Content",
  idempotency_key: "candidate-create",
} as const

test("enforces the 2,000,000-code-point MemoryCandidate content limit", () => {
  // Given: plain candidate content at and just beyond the product boundary.
  const boundary = { ...BASE_CREATE, content: "m".repeat(2_000_000) }
  const overlong = { ...BASE_CREATE, content: "m".repeat(2_000_001) }

  // When: the candidate boundary parses each request.
  const accepted = CreateMemoryCandidateRequestSchema.safeParse(boundary)
  const rejected = CreateMemoryCandidateRequestSchema.safeParse(overlong)

  // Then: the declared maximum is inclusive.
  expect(accepted.success).toBe(true)
  expect(rejected.success).toBe(false)
})

test("preserves whitespace-only MemoryCandidate content", () => {
  // Given: meaningful plain content composed only of whitespace.
  // When: the candidate boundary parses it.
  const parsed = CreateMemoryCandidateRequestSchema.parse({ ...BASE_CREATE, content: " \n " })

  // Then: content is not normalized like metadata fields.
  expect(parsed.content).toBe(" \n ")
})

test("counts supporting Entry IDs in Unicode code points", () => {
  // Given: supporting IDs at and beyond the 256-code-point boundary.
  const boundary = { ...BASE_CREATE, supporting_entry_ids: ["😀".repeat(256)] }
  const overlong = { ...BASE_CREATE, supporting_entry_ids: ["😀".repeat(257)] }

  // When: the candidate boundary parses each request.
  const accepted = CreateMemoryCandidateRequestSchema.safeParse(boundary)
  const rejected = CreateMemoryCandidateRequestSchema.safeParse(overlong)

  // Then: one surrogate pair counts as one public character.
  expect(accepted.success).toBe(true)
  expect(rejected.success).toBe(false)
})

test("rejects a raw-overlong padded MemoryCandidate source reference", () => {
  // Given: 2,049 raw code points that trim to a valid 2,048-code-point reference.
  const request = { ...BASE_CREATE, source_reference: ` ${"s".repeat(2_048)}` }

  // When: the candidate boundary parses the request.
  const parsed = CreateMemoryCandidateRequestSchema.safeParse(request)

  // Then: raw input length is enforced before trim.
  expect(parsed.success).toBe(false)
})

test("counts MemoryCandidate body idempotency keys in Unicode code points", () => {
  // Given: candidate keys at and beyond the 512-code-point boundary.
  const boundary = { ...BASE_CREATE, idempotency_key: "😀".repeat(512) }
  const overlong = { ...BASE_CREATE, idempotency_key: "😀".repeat(513) }

  // When: the candidate boundary parses each request.
  const accepted = CreateMemoryCandidateRequestSchema.safeParse(boundary)
  const rejected = CreateMemoryCandidateRequestSchema.safeParse(overlong)

  // Then: the Unicode body key accepts 512 code points and rejects 513.
  expect(accepted.success).toBe(true)
  expect(rejected.success).toBe(false)
})

test("rejects a raw-overlong padded governance note", () => {
  // Given: a confirmation note whose 4,097 raw code points trim to 4,096.
  const request = {
    library_id: "lib_primary",
    idempotency_key: "candidate-confirm",
    governance_note: ` ${"g".repeat(4_096)}`,
  }

  // When: the confirmation boundary parses the request.
  const parsed = ConfirmMemoryCandidateRequestSchema.safeParse(request)

  // Then: raw padding cannot bypass the public maximum.
  expect(parsed.success).toBe(false)
})
