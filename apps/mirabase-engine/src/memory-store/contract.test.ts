import { expect, test } from "vitest"

import {
  ACCOUNT_MEMORY_KINDS,
  AccountMemorySourceSchema,
  CreateAccountMemoryRequestSchema,
  ListAccountMemoryRequestSchema,
} from "./contract.js"
import { initialAccountMemoryStatus } from "./service.js"
import { canonicalJson } from "./store.js"
import { createAccountMemoryFingerprint } from "./fingerprint.js"

const request = {
  kind: "fact" as const,
  text: "I work in Shanghai",
  mode: "explicit" as const,
  source: { kind: "turn" as const, turn_id: "turn-17", quote: "Remember that I work in Shanghai" },
  idempotency_key: "remember-17",
}

test("usage aggregates need evidence and remain candidates even with an explicit activation mode", () => {
  const evidence = { event_names: ["ask-turn-success"], window_days: 7, count: 12 }
  for (const mode of ["explicit", "inferred", "selected", "interview"] as const) {
    const parsed = CreateAccountMemoryRequestSchema.parse({ ...request, source: "usage", evidence, mode })
    expect(parsed.source).toEqual({ kind: "usage", quote: request.text, evidence })
    expect(initialAccountMemoryStatus(parsed)).toBe("candidate")
  }
  for (const invalid of [undefined, { ...evidence, count: 0 }, { ...evidence, window_days: 0 },
    { ...evidence, event_names: [] }, { ...evidence, event_names: ["https://private.test/path"] },
    { ...evidence, raw_events: [] }]) {
    expect(CreateAccountMemoryRequestSchema.safeParse({ ...request, source: "usage", evidence: invalid }).success).toBe(false)
  }
  expect(CreateAccountMemoryRequestSchema.safeParse({ ...request, evidence }).success).toBe(false)
})

test("account memory requires typed provenance and rejects account/tenant impersonation fields", () => {
  expect(CreateAccountMemoryRequestSchema.safeParse({ ...request, source: undefined }).success).toBe(false)
  expect(CreateAccountMemoryRequestSchema.safeParse({ ...request, principal_id: "another-user" }).success).toBe(false)
  expect(CreateAccountMemoryRequestSchema.safeParse({ ...request, tenant_id: "another-tenant" }).success).toBe(false)
  expect(AccountMemorySourceSchema.safeParse({ kind: "turn", turn_id: "turn-17" }).success).toBe(false)
  expect(
    AccountMemorySourceSchema.safeParse({ kind: "inference", entry_ids: [], quote: "I work in Shanghai" }).success,
  ).toBe(false)
  expect(AccountMemorySourceSchema.safeParse({
    kind: "external_agent",grant_id:"verified-grant",entry_ids:[],quote:"Remember that I work in Shanghai",
  }).success).toBe(true)
  expect(AccountMemorySourceSchema.safeParse({kind:"external_agent",grant_id:"verified-grant",entry_ids:[]}).success).toBe(false)
  expect(
    AccountMemorySourceSchema.safeParse({
      kind: "interview",
      interview_step: "S1",
      turn_id: "answer",
      quote: "Founder",
    }).success,
  ).toBe(false)
  expect(
    AccountMemorySourceSchema.parse({
      kind: "interview",
      interview_step: "S1",
      question_turn_id: "question",
      turn_id: "answer",
      quote: "Founder",
    }),
  ).toMatchObject({ question_turn_id: "question", turn_id: "answer" })
})

test("explicit user statements activate every declared kind; inference and external grants never self-confirm", () => {
  for (const kind of ACCOUNT_MEMORY_KINDS) {
    expect(initialAccountMemoryStatus({ ...request, kind })).toBe("active")
    expect(initialAccountMemoryStatus({ ...request, kind, mode: "inferred" })).toBe("candidate")
    expect(
      initialAccountMemoryStatus({
        ...request,
        kind,
        source: { kind: "external_agent", grant_id: "grant", entry_ids: ["entry"], quote: "evidence" },
      }),
    ).toBe("candidate")
  }
  expect(initialAccountMemoryStatus({ ...request, kind: "role", mode: "selected" })).toBe("active")
  expect(initialAccountMemoryStatus({ ...request, kind: "project", mode: "selected" })).toBe("active")
  expect(initialAccountMemoryStatus({ ...request, kind: "fact", mode: "selected" })).toBe("candidate")
  expect(
    initialAccountMemoryStatus({
      ...request,
      kind: "interview_answer",
      mode: "interview",
      source: { kind: "interview", question_turn_id: "q", turn_id: "a", interview_step: "S2", quote: "Founder" },
    }),
  ).toBe("active")
  expect(initialAccountMemoryStatus({ ...request, kind: "project", mode: "interview" })).toBe("candidate")
  for (const kind of ["project", "commitment"] as const) {
    expect(
      initialAccountMemoryStatus({
        ...request,
        kind,
        mode: "interview",
        source: {
          kind: "interview",
          question_turn_id: "q",
          turn_id: "a",
          interview_step: "S2",
          quote: "I am preparing a launch",
        },
      }),
    ).toBe("active")
    expect(
      initialAccountMemoryStatus({
        ...request,
        kind,
        mode: "inferred",
        source: {
          kind: "interview",
          question_turn_id: "q",
          turn_id: "a",
          interview_step: "S2",
          quote: "I am preparing a launch",
        },
      }),
    ).toBe("candidate")
  }
})

test("wire limits count Unicode code points and reject impossible validity windows", () => {
  const emoji = "🧠".repeat(2_000)
  expect(CreateAccountMemoryRequestSchema.safeParse({ ...request, text: emoji }).success).toBe(true)
  expect(CreateAccountMemoryRequestSchema.safeParse({ ...request, text: `${emoji}a` }).success).toBe(false)
  expect(
    CreateAccountMemoryRequestSchema.safeParse({
      ...request,
      valid_from: "2026-10-22T00:00:00Z",
      valid_to: "2026-10-21T23:59:59Z",
    }).success,
  ).toBe(false)
  expect(CreateAccountMemoryRequestSchema.safeParse({ ...request, valid_to: null }).success).toBe(true)
  expect(CreateAccountMemoryRequestSchema.safeParse({ ...request, confidence: 1.1 }).success).toBe(false)
  expect(CreateAccountMemoryRequestSchema.safeParse({ ...request, value: { text: "x".repeat(16_384) } }).success).toBe(
    false,
  )
  expect(ListAccountMemoryRequestSchema.safeParse({ status: "forgotten", limit: "200" }).success).toBe(true)
  expect(ListAccountMemoryRequestSchema.safeParse({ limit: 201 }).success).toBe(false)
})

test("forgotten fingerprints resist harmless normalization but stay private to account and kind", () => {
  const memoryFingerprint = createAccountMemoryFingerprint({ MIRABASE_ACCOUNT_MEMORY_KEY_SECRET: "account-memory-contract-test-key" })
  const key = memoryFingerprint("tenant-a", "alice", "fact", "  ＡＩ\n is useful ")
  expect(key).toBe(memoryFingerprint("tenant-a", "alice", "fact", "ai is useful"))
  expect(key).not.toBe(memoryFingerprint("tenant-a", "bob", "fact", "ai is useful"))
  expect(key).not.toBe(memoryFingerprint("tenant-b", "alice", "fact", "ai is useful"))
  expect(key).not.toBe(memoryFingerprint("tenant-a", "alice", "preference", "ai is useful"))
  expect(canonicalJson({ b: { z: 1, a: 2 }, a: [3, 4] })).toBe(canonicalJson({ a: [3, 4], b: { a: 2, z: 1 } }))
})
