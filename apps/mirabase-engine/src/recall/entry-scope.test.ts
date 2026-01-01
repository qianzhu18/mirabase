import { expect, test } from "vitest"
import type { Queryable } from "@mirabase/database"
import { assertEntriesWithinSpaces } from "./entry-scope.js"
import { accountMemoryScope } from "./account-memory-scope.js"

function database(ids: readonly string[]): Queryable {
  return {
    query: async <T>() => ({ rows: ids.map(id => ({ id })) as T[] }),
    exec: async () => { throw new Error("entry scope must be read-only") },
  }
}

test("entry membership rejects the entire selection when even one ID is missing", async () => {
  await expect(assertEntriesWithinSpaces(database(["entry-a"]), "tenant-a", ["space-a"], ["entry-a", "entry-b"]))
    .rejects.toMatchObject({ code: "invalid_scope", status: 400, field: "scope.entry_ids" })
  await expect(assertEntriesWithinSpaces(database(["entry-a"]), "tenant-a", ["space-a"], ["entry-a", "entry-a"]))
    .resolves.toBeUndefined()
})

test("private account evidence obeys explicit entry scope in its candidate and authority SQL", () => {
  const filter = { entryIds: ["entry-a"], libraries: { ids: ["space-a"], includeUncollected: false } }
  const scope = accountMemoryScope("tenant-a", "owner-a", undefined, undefined, filter)
  expect(scope.clauses).toContain("en.id = ANY($3::text[])")
  expect(scope.clauses).toContain("en.collection_id = ANY($4::text[])")
  expect(scope.params).toEqual(["tenant-a", "owner-a", ["entry-a"], ["space-a"]])
})
