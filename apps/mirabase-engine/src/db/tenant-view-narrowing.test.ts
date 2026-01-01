import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { bindDbToScope, runAcrossAllTenants, runInTenantScope } from "@mirabase/database"
import type { Db, Queryable } from "@mirabase/database"
import { afterEach, beforeEach, expect, test } from "vitest"

import type { Engine } from "../engine.js"
import { createEngine, withEngineTenant } from "../engine.js"
import { KNOWLEDGE_APPEND_AUTHORIZATION } from "../authority/tier-policy.js"
import { createEntry } from "../entries/entry-create.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"

// A cross-tenant scan (`runAcrossAllTenants`) hands each row to a per-tenant helper through `withEngineTenant`. The
// tenant view used to yield to the scan's all-tenants scope, so the helper ran with row-level security off: one
// statement without `WHERE tenant = …` and it read or changed every tenant. A view made inside the all-tenants scope
// now narrows it to its tenant. The statements below omit the tenant filter on purpose; they are what is being tested.

const TENANT_A = "tenant_alpha"
const TENANT_B = "tenant_beta"
const TENANT_PROCESS = "tenant_process"

let l0Dir: string
let engine: Engine
let admin: Db

async function owners(db: Queryable): Promise<readonly string[]> {
  const result = await db.query<{ readonly tenant: string }>("SELECT tenant FROM entries ORDER BY tenant")
  return result.rows.map((row) => row.tenant)
}

beforeEach(async () => {
  l0Dir = mkdtempSync(join(tmpdir(), "mirabase-tenant-view-"))
  engine = await createEngine(
    { l0Dir, env: { MIRABASE_EMBEDDING: "hash" } },
    { tenant: TENANT_PROCESS, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex() },
  )
  admin = bindDbToScope(engine.db, { kind: "all", reason: "tenant-view-narrowing-test" })
  for (const [tenant, title] of [[TENANT_A, "alpha note"], [TENANT_B, "beta note"]] as const) {
    await createEntry(
      withEngineTenant(engine, tenant),
      { input: { kind: "content", content: `${title} body` }, source: { source_type: "note" } },
      KNOWLEDGE_APPEND_AUTHORIZATION,
    )
  }
})

afterEach(async () => {
  await engine.db.close()
  rmSync(l0Dir, { recursive: true, force: true })
})

test("a tenant view inside an all-tenants scope reads only its tenant", async () => {
  expect(await owners(admin)).toEqual([TENANT_A, TENANT_B])
  await runAcrossAllTenants("scan", async () => {
    // The scan itself still sees every tenant through the engine's default binding.
    expect(await owners(engine.db)).toEqual([TENANT_A, TENANT_B])
    expect(await owners(withEngineTenant(engine, TENANT_A).db)).toEqual([TENANT_A])
    expect(await owners(withEngineTenant(engine, TENANT_B).db)).toEqual([TENANT_B])
    expect(await withEngineTenant(engine, TENANT_A).db.transaction((tx) => owners(tx))).toEqual([TENANT_A])
    // Narrowing ends with each statement.
    expect(await owners(engine.db)).toEqual([TENANT_A, TENANT_B])
  })
})

test("a write without a tenant filter through a tenant view cannot reach another tenant", async () => {
  await runAcrossAllTenants("scan", () =>
    withEngineTenant(engine, TENANT_A).db.query("UPDATE entries SET updated_at = '2001-01-01T00:00:00Z'"))
  const touched = await admin.query<{ readonly tenant: string }>(
    "SELECT tenant FROM entries WHERE updated_at = '2001-01-01T00:00:00Z' ORDER BY tenant")
  expect(touched.rows.map((row) => row.tenant)).toEqual([TENANT_A])
})

test("an all-tenants scope declared after the view was made still wins", async () => {
  // A request handler holds a tenant view and declares a cross-tenant read on purpose (resolving a publication that
  // another tenant shared). That must keep working.
  const view = withEngineTenant(engine, TENANT_A)
  expect(await runAcrossAllTenants("public-lookup", () => owners(view.db))).toEqual([TENANT_A, TENANT_B])
  // The same holds for a nested declaration inside a scan.
  await runAcrossAllTenants("scan", async () => {
    const scanned = withEngineTenant(engine, TENANT_A)
    expect(await owners(scanned.db)).toEqual([TENANT_A])
    expect(await runAcrossAllTenants("lookup", () => owners(scanned.db))).toEqual([TENANT_A, TENANT_B])
  })
})

test("a declared tenant scope is not replaced by the view's tenant", async () => {
  // A request scope (the authenticated tenant) stays in force: the view narrows all tenants, it never switches tenant.
  expect(await runInTenantScope(TENANT_B, () => owners(withEngineTenant(engine, TENANT_A).db))).toEqual([TENANT_B])
  expect(await owners(withEngineTenant(engine, TENANT_A).db)).toEqual([TENANT_A])
})
