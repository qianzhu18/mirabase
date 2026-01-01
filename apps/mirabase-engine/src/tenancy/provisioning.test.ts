import { afterEach, beforeEach, expect, test } from "vitest"

import { bindDbToScope } from "@mirabase/database"
import { createCloudTestFixture, type CloudTestFixture } from "../cloud-api/test-fixture.js"
import type { Engine } from "../engine.js"
import { openSharedSchema } from "../testing/concurrency.js"
import { createMirabaseProvisioningPort } from "../tenancy/provisioning.js"

let fixture: CloudTestFixture

beforeEach(async () => {
  fixture = await createCloudTestFixture()
})

afterEach(async () => {
  await fixture.close()
})

const identity = (subject: string) => ({
  issuer: "https://auth.example.test",
  subject,
  tenantId: "tenant-provision",
})

test("the first provisioning creates the principal and identity and the second is an idempotent hit", async () => {
  const port = createMirabaseProvisioningPort(fixture.engine)

  const first = await port.ensurePrincipal({
    ...identity("alice-new"),
    capabilities: ["knowledge:read", "knowledge:write"],
  })
  expect(first.outcome).toBe("created")
  expect(first.tenantId).toBe("tenant-provision")
  expect([...first.capabilities].sort()).toEqual(["knowledge:read", "knowledge:write"])

  const second = await port.ensurePrincipal({
    ...identity("alice-new"),
    capabilities: ["knowledge:read"],
  })
  expect(second.outcome).toBe("existing")
  expect(second.principalId).toBe(first.principalId)
})

test("the same external identity under another tenant is a 409, not an idempotent hit", async () => {
  const port = createMirabaseProvisioningPort(fixture.engine)
  await port.ensurePrincipal(identity("bob-new"))

  await expect(
    port.ensurePrincipal({ ...identity("bob-new"), tenantId: "tenant-other" }),
  ).rejects.toMatchObject({ status: 409 })
})

test("the port rejects an unknown capability and names the offending word", async () => {
  const port = createMirabaseProvisioningPort(fixture.engine)
  await expect(
    port.ensurePrincipal({
      ...identity("carol-new"),
      capabilities: ["knowledge:reed" as never],
    }),
  ).rejects.toMatchObject({ status: 422 })
  await expect(
    port.ensurePrincipal({ ...identity("carol-new"), capabilities: ["nope" as never] }),
  ).rejects.toThrow(/nope/)
})

test("provisioning writes the identity directory through a cross-tenant handle that the engine's own tenant cannot see", async () => {
  const port = createMirabaseProvisioningPort(fixture.engine)
  const created = await port.ensurePrincipal(identity("dave-new"))

  const admin = bindDbToScope(fixture.engine.db, { kind: "all", reason: "test-assert" })
  const row = await admin.query<{ readonly tenant: string }>(
    "SELECT tenant FROM principals WHERE id = $1",
    [created.principalId],
  )
  expect(row.rows[0]?.tenant).toBe("tenant-provision")
})

test("the default library is idempotent across repeated provisioning", async () => {
  const port = createMirabaseProvisioningPort(fixture.engine)
  const principal = await port.ensurePrincipal(identity("erin-new"))

  const first = await port.ensureDefaultLibrary({
    tenantId: principal.tenantId,
    principalId: principal.principalId,
    name: "My Knowledge",
  })
  const second = await port.ensureDefaultLibrary({
    tenantId: principal.tenantId,
    principalId: principal.principalId,
    name: "My Knowledge",
  })
  expect(first.outcome).toBe("created")
  expect(second.outcome).toBe("existing")
  expect(second.libraryId).toBe(first.libraryId)

  // An older host may call twice with two names. The idempotency key of the default Space is the owner, not the name,
  // so the second name must not create another Space.
  const legacyWorkCall = await port.ensureDefaultLibrary({
    tenantId: principal.tenantId,
    principalId: principal.principalId,
    name: "Work",
  })
  expect(legacyWorkCall).toEqual({ libraryId: first.libraryId, outcome: "existing" })
  const spaces = await fixture.engine.db.query<{
    readonly name: string
    readonly is_default: boolean
  }>(
    `SELECT name, is_default FROM collections
      WHERE tenant = $1 AND owner_principal_id = $2 AND state = 'active'`,
    [principal.tenantId, principal.principalId],
  )
  expect(spaces.rows).toEqual([{ name: "My Knowledge", is_default: true }])
})

test("concurrent default Space provisioning for one owner creates one row", async () => {
  const shared = await openSharedSchema()
  try {
    const dbA = await shared.open()
    const dbB = await shared.open()
    const engineA: Engine = { ...fixture.engine, db: dbA }
    const engineB: Engine = { ...fixture.engine, db: dbB }
    const principal = await createMirabaseProvisioningPort(engineA).ensurePrincipal({
      issuer: "https://auth.example.test",
      subject: "concurrent-default",
      tenantId: "tenant-provision",
    })

    const [first, second] = await Promise.all([
      createMirabaseProvisioningPort(engineA).ensureDefaultLibrary({
        tenantId: principal.tenantId,
        principalId: principal.principalId,
        name: "My Knowledge",
      }),
      createMirabaseProvisioningPort(engineB).ensureDefaultLibrary({
        tenantId: principal.tenantId,
        principalId: principal.principalId,
        name: "My Knowledge",
      }),
    ])

    expect(second.libraryId).toBe(first.libraryId)
    const stored = await dbA.query<{
      readonly id: string
      readonly is_default: boolean
      readonly state: string
    }>(
      `SELECT id, is_default, state FROM collections
        WHERE tenant = $1 AND owner_principal_id = $2`,
      [principal.tenantId, principal.principalId],
    )
    expect(stored.rows).toEqual([{
      id: first.libraryId,
      is_default: true,
      state: "active",
    }])
  } finally {
    await shared.dispose()
  }
})

test("setCapabilities rewrites the grant and returns 404 for a missing principal", async () => {
  const port = createMirabaseProvisioningPort(fixture.engine)
  const principal = await port.ensurePrincipal({
    ...identity("frank-new"),
    capabilities: ["knowledge:read"],
  })
  const updated = await port.setCapabilities({
    principalId: principal.principalId,
    capabilities: ["knowledge:read", "knowledge:manage"],
  })
  expect([...updated].sort()).toEqual(["knowledge:manage", "knowledge:read"])

  await expect(
    port.setCapabilities({ principalId: "prn_missing", capabilities: [] }),
  ).rejects.toMatchObject({ status: 404 })
})

test("revoking an identity keeps the principal", async () => {
  const port = createMirabaseProvisioningPort(fixture.engine)
  const principal = await port.ensurePrincipal(identity("grace-new"))

  expect(await port.revokeIdentity({ issuer: identity("grace-new").issuer, subject: "grace-new" })).toBe(true)
  expect(await port.revokeIdentity({ issuer: identity("grace-new").issuer, subject: "grace-new" })).toBe(false)

  const admin = bindDbToScope(fixture.engine.db, { kind: "all", reason: "test-assert" })
  const stillThere = await admin.query("SELECT id FROM principals WHERE id = $1", [principal.principalId])
  expect(stillThere.rows).toHaveLength(1)
})
