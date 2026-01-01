import { expect, test, vi } from "vitest"

import type { Db, QueryResult, Transaction } from "@mirabase/database"
import type { Engine } from "../engine.js"
import {
  deleteStructuredListForSpace,
  updateStructuredListForSpace,
  upsertStructuredRowsForSpace,
} from "../organization/lists.js"

function engineWith(queryMock: ReturnType<typeof vi.fn>): Engine {
  const query = queryMock as unknown as Db["query"]
  const tx: Transaction = { query, exec: vi.fn(async () => []) }
  const db: Db = {
    ...tx,
    transaction: (callback) => callback(tx),
    close: () => Promise.resolve(),
  }
  return { tenant: "tenant-a", db } as unknown as Engine
}

test("scoped list updates and deletes carry the resolved Space through the mutation predicate", async () => {
  const query = vi.fn(async (sql: string, params: readonly unknown[] = []): Promise<QueryResult> => {
    expect(sql).toContain("collection_id IS NOT DISTINCT FROM")
    expect(params.at(-1)).toBe("space-a")
    return { rows: [{ id: "list-a" }] }
  })
  const engine = engineWith(query)
  await expect(updateStructuredListForSpace(engine, "space-a", "list-a", { name: "Renamed" }))
    .resolves.toBe(true)
  await expect(deleteStructuredListForSpace(engine, "space-a", "list-a"))
    .resolves.toBe(true)
})

test("cross-Space entry bindings fail closed before any row mutation", async () => {
  const query = vi.fn(async (sql: string): Promise<QueryResult> => {
    if (sql.startsWith("SELECT id FROM structured_lists")) return { rows: [{ id: "list-a" }] }
    if (sql.startsWith("SELECT id FROM entries")) return { rows: [] }
    if (sql.includes("INSERT INTO structured_rows")) throw new Error("mutation must not run")
    throw new Error(`unexpected query: ${sql}`)
  })
  const result = await upsertStructuredRowsForSpace(
    engineWith(query),
    "space-a",
    "list-a",
    [{ id: "row-a", entryId: "entry-other-space", cells: { title: "x" } }],
  )
  expect(result).toEqual({ kind: "not_found" })
  expect(query.mock.calls.some(([sql]) => String(sql).includes("INSERT INTO structured_rows"))).toBe(false)
})

test("a conflicting row id outside the scoped list cannot be reassigned", async () => {
  const query = vi.fn(async (sql: string): Promise<QueryResult> => {
    if (sql.startsWith("SELECT id FROM structured_lists")) return { rows: [{ id: "list-a" }] }
    if (sql.includes("INSERT INTO structured_rows")) return { rows: [] }
    throw new Error(`unexpected query: ${sql}`)
  })
  await expect(upsertStructuredRowsForSpace(
    engineWith(query),
    null,
    "list-a",
    [{ id: "row-owned-by-another-list" }],
  )).resolves.toEqual({ kind: "not_found" })
})
