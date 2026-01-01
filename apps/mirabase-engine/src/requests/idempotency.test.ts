import { expect, test } from "vitest"
import { z } from "zod"

import type { Transaction } from "@mirabase/database"
import { PrincipalIdSchema, TenantIdSchema, type AuthContext } from "../access/auth/index.js"
import { beginIdempotentCommand } from "./idempotency.js"

const auth: AuthContext = {
  principal_id: PrincipalIdSchema.parse("principal-alice"),
  tenant_id: TenantIdSchema.parse("tenant-acme"),
  roles: ["member"],
  entitlements: ["plan:test"],
  capabilities: ["knowledge:manage"],
}

function queryCountingTransaction(): { readonly tx: Transaction; readonly queryCount: () => number } {
  let queryCount = 0
  const tx = {
    async query(): Promise<{ readonly rows: readonly [] }> {
      queryCount += 1
      throw new Error("unexpected transaction query")
    },
    async exec(): Promise<readonly []> {
      return []
    },
  } satisfies Transaction
  return { tx, queryCount: () => queryCount }
}

function emptyIdempotencyTransaction(): Transaction {
  return {
    async query<Row = unknown>(): Promise<{ readonly rows: readonly Row[] }> {
      return { rows: [] }
    },
    async exec(): Promise<readonly []> {
      return []
    },
  }
}

test("rejects a missing Idempotency-Key before querying or locking", async () => {
  // Given: a transaction whose query would expose any pre-validation database work.
  const counting = queryCountingTransaction()

  // When: a governance command omits Idempotency-Key.
  const rejected = beginIdempotentCommand(counting.tx, {
    auth,
    key: undefined,
    operation: "entry:delete",
    input: { entry_id: "ent_1" },
    responseSchema: z.object({ ok: z.literal(true) }),
  })

  // Then: validation is stable and no advisory lock or metadata query runs.
  await expect(rejected).rejects.toMatchObject({
    code: "validation_error",
    status: 422,
    field: "Idempotency-Key",
  })
  expect(counting.queryCount()).toBe(0)
})

test("rejects an invalid Idempotency-Key before querying or locking", async () => {
  // Given: a transaction whose query would expose any pre-validation database work.
  const counting = queryCountingTransaction()

  // When: a governance command carries a control character in Idempotency-Key.
  const rejected = beginIdempotentCommand(counting.tx, {
    auth,
    key: "invalid\u0001",
    operation: "entry:delete",
    input: { entry_id: "ent_1" },
    responseSchema: z.object({ ok: z.literal(true) }),
  })

  // Then: validation is stable and no advisory lock or metadata query runs.
  await expect(rejected).rejects.toMatchObject({
    code: "validation_error",
    status: 422,
    field: "Idempotency-Key",
  })
  expect(counting.queryCount()).toBe(0)
})

test("returns complete storage metadata when a valid key has no prior record", async () => {
  // Given: a transaction with no stored command for a valid governance key.
  const tx = emptyIdempotencyTransaction()

  // When: the command begins for the first time.
  const decision = await beginIdempotentCommand(tx, {
    auth,
    key: "entry-delete-first",
    operation: "entry:delete",
    input: { entry_id: "ent_1" },
    responseSchema: z.object({ ok: z.literal(true) }),
  })

  // Then: proceeding always carries both persistence coordinates.
  expect(decision).toMatchObject({
    kind: "proceed",
    storageKey: expect.stringMatching(/^cloud:idempotency:[0-9a-f]{64}$/),
    fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/),
    tenantId: "tenant-acme",
    principalId: "principal-alice",
    key: "entry-delete-first",
  })
})
