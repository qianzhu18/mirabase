import { expect, test, vi } from "vitest"

import { advisoryLockKey } from "../db/advisory-lock.js"
import type { Db, QueryResult, Transaction } from "@mirabase/database"
import type { Engine } from "../engine.js"
import {
  authorizeHostPrincipal,
  HostPortError,
  inAuthorizedHostSpace,
} from "../tenancy/host-scope.js"

function fixture() {
  const queryMock = vi.fn(async (sql: string, params: readonly unknown[] = []): Promise<QueryResult> => {
    if (sql.includes("FROM principals")) {
      const [principalId, tenantId] = params
      return principalId === "principal-a" && tenantId === "tenant-a"
        ? { rows: [{ capabilities: ["knowledge:read", "knowledge:write", "knowledge:manage"] }] }
        : principalId === "principal-view" && tenantId === "tenant-a"
          ? { rows: [{ capabilities: ["knowledge:read"] }] }
          : { rows: [] }
    }
    if (sql.includes("FROM collections AS space")) {
      const [spaceIds, tenantId, principalId] = params as [readonly string[], string, string]
      if (spaceIds.length !== 1 || spaceIds[0] !== "space-a" || tenantId !== "tenant-a") return { rows: [] }
      return {
        rows: [{
          id: "space-a",
          is_default: false,
          access_role: principalId === "principal-a" ? "owner" : "viewer",
        }],
      }
    }
    if (sql.includes("pg_advisory_xact_lock")) return { rows: [] }
    if (sql.includes("mirabase_guard_tenant_lifecycle_write")) return { rows: [] }
    throw new Error(`unexpected query: ${sql}`)
  })
  const query = queryMock as unknown as Db["query"]
  const tx: Transaction = { query, exec: vi.fn(async () => []) }
  const db: Db = {
    ...tx,
    transaction: (callback) => callback(tx),
    close: () => Promise.resolve(),
  }
  return { engine: { tenant: "bootstrap", db } as unknown as Engine, query: queryMock }
}

test("wrong-tenant and missing principals are indistinguishable and do not enter the operation", async () => {
  const { engine } = fixture()
  const operation = vi.fn(async () => "called")

  await expect(inAuthorizedHostSpace(engine, {
    tenantId: "tenant-b",
    principalId: "principal-a",
    spaceId: "space-a",
  }, "write", operation)).rejects.toMatchObject({
    name: "HostPortError",
    code: "not_found",
    status: 404,
  })
  await expect(authorizeHostPrincipal(engine, {
    tenantId: "tenant-a",
    principalId: "principal-missing",
  }, "knowledge:read")).rejects.toMatchObject({ code: "not_found", status: 404 })
  expect(operation).not.toHaveBeenCalled()
})

test("capability and Space role are separate authorization gates", async () => {
  const { engine } = fixture()
  await expect(authorizeHostPrincipal(engine, {
    tenantId: "tenant-a",
    principalId: "principal-view",
  }, "knowledge:write")).rejects.toEqual(
    expect.objectContaining<Partial<HostPortError>>({ code: "forbidden", status: 403 }),
  )
})

test("Space writers resolve stable ownership and participate in the taxonomy advisory lock", async () => {
  const { engine, query } = fixture()
  const result = await inAuthorizedHostSpace(engine, {
    tenantId: "tenant-a",
    principalId: "principal-a",
    spaceId: "space-a",
  }, "write", async (authorized) => ({
    tenant: authorized.engine.tenant,
    spaceId: authorized.spaceId,
    collectionId: authorized.collectionId,
  }))

  expect(result).toEqual({ tenant: "tenant-a", spaceId: "space-a", collectionId: "space-a" })
  const locks = query.mock.calls
    .filter(([sql]) => String(sql).includes("pg_advisory_xact_lock"))
    .map(([, params]) => (params as readonly string[])[0])
  expect(locks).toEqual([
    advisoryLockKey(["organization-taxonomy-space", "tenant-a", "space-a"]),
  ])
})

test("concurrent public Space writers each join the same scoped lock contract", async () => {
  const { engine, query } = fixture()
  const input = {
    tenantId: "tenant-a",
    principalId: "principal-a",
    spaceId: "space-a",
  } as const
  await Promise.all([
    inAuthorizedHostSpace(engine, input, "write", async () => "first"),
    inAuthorizedHostSpace(engine, input, "write", async () => "second"),
  ])
  const locks = query.mock.calls.filter(([sql]) => String(sql).includes("pg_advisory_xact_lock"))
  expect(locks).toHaveLength(2)
  expect(locks.every(([, params]) => (params as readonly string[])[0] === advisoryLockKey([
    "organization-taxonomy-space",
    "tenant-a",
    "space-a",
  ]))).toBe(true)
})
