import { bindDbToScope } from "@mirabase/database"
import { afterEach, beforeEach, expect, test, vi } from "vitest"

import { createApiKeyFixture, keyHeaders, type ApiKeyFixture } from "../developer-api/api-key-test-support.js"
import { bootstrapDeveloperTenant, recoverDeveloperRootKey } from "./developer-bootstrap.js"

const TENANT = "tenant-new"
const ENV = { MIRABASE_DEVELOPER_API: "on", MIRABASE_API_KEY: "bootstrap-ops-key" } as const
const INPUT = { tenantId: TENANT, spaceName: "Default", keyName: "root" } as const

let fixture: ApiKeyFixture

beforeEach(async () => {
  fixture = await createApiKeyFixture({ engineEnv: ENV })
})

afterEach(async () => { await fixture.close() })

function tenantDb() {
  return bindDbToScope(fixture.engine.db, { kind: "tenant", tenant: TENANT })
}

test("creates the first admin, default Space and root key, and the key works immediately", async () => {
  const receipt = await bootstrapDeveloperTenant(tenantDb(), INPUT)
  const app = fixture.appWithEnv(ENV)
  const whoami = await app.request("/v2/whoami", { headers: keyHeaders(receipt.key.token) })
  expect(whoami.status).toBe(200)
  expect(await whoami.json()).toMatchObject({
    tenant_id: TENANT,
    principal: { id: receipt.principal_id, kind: "human", roles: ["tenant_admin"] },
    effective_capabilities: expect.arrayContaining(["knowledge:manage", "knowledge:write"]),
  })
  const spaces = await app.request("/v2/spaces", { headers: keyHeaders(receipt.key.token) })
  expect(await spaces.json()).toMatchObject({ data: [{ id: receipt.space_id, is_default: true, access_role: "owner" }] })

  const issued = await app.request("/v2/api-keys", {
    method: "POST", headers: keyHeaders(receipt.key.token),
    body: JSON.stringify({ actor_id: receipt.principal_id, name: "second", grant_capabilities: ["knowledge:read"] }),
  })
  expect(issued.status).toBe(201)

  const events = await fixture.admin.query<{ readonly action: string }>(
    "SELECT action FROM access_events WHERE tenant = $1 AND principal_id = $2", [TENANT, receipt.principal_id])
  expect(events.rows.map((row) => row.action)).toEqual(expect.arrayContaining(["principal.create", "api_key.issue"]))
})

test("stores only the hash and rejects a rerun without issuing another key", async () => {
  const receipt = await bootstrapDeveloperTenant(tenantDb(), INPUT)
  await expect(bootstrapDeveloperTenant(tenantDb(), INPUT)).rejects.toMatchObject({ code: "tenant_not_empty", status: 409 })
  const keys = await fixture.admin.query<{ readonly row: string }>("SELECT api_keys::text AS row FROM api_keys WHERE tenant = $1", [TENANT])
  expect(keys.rows).toHaveLength(1)
  expect(keys.rows[0]?.row).not.toContain(receipt.key.token)
})

test("rejects a tenant that already has principals", async () => {
  const occupied = bindDbToScope(fixture.engine.db, { kind: "tenant", tenant: "tenant-acme" })
  await expect(bootstrapDeveloperTenant(occupied, { ...INPUT, tenantId: "tenant-acme" }))
    .rejects.toMatchObject({ code: "tenant_not_empty" })
})

test("the process fallback tenant cannot be opened as a tenant", async () => {
  // Statements that declare no scope run as `tenant_local`; a real tenant with that name would be what they all read.
  const reserved = bindDbToScope(fixture.engine.db, { kind: "tenant", tenant: "tenant_local" })
  await expect(bootstrapDeveloperTenant(reserved, { ...INPUT, tenantId: "tenant_local" }))
    .rejects.toMatchObject({ code: "validation_error", status: 422, field: "tenant" })
  const admin = bindDbToScope(fixture.engine.db, { kind: "all", reason: "reserved-tenant-test" })
  expect((await admin.query("SELECT 1 FROM principals WHERE tenant = 'tenant_local'")).rows).toEqual([])
})

test("CLI stops before touching the database when the switch is off, the connection string is missing or the tenant is missing", async () => {
  const stderr = vi.spyOn(console, "error").mockImplementation(() => {})
  const argv = process.argv
  const run = async (args: readonly string[]): Promise<string> => {
    vi.resetModules()
    stderr.mockClear()
    process.argv = ["node", "developer-bootstrap-cli.js", ...args]
    await import("./developer-bootstrap-cli.js")
    await vi.waitFor(() => expect(stderr).toHaveBeenCalled())
    return stderr.mock.calls.flat().map(String).join(" ")
  }
  try {
    vi.stubEnv("MIRABASE_DEVELOPER_API", "off")
    vi.stubEnv("MIRABASE_DEVELOPER_BOOTSTRAP_DATABASE_URL", "")
    expect(await run(["--tenant", "tenant-x"])).toContain("MIRABASE_DEVELOPER_API")
    vi.stubEnv("MIRABASE_DEVELOPER_API", "on")
    expect(await run(["--tenant", "tenant-x"])).toContain("MIRABASE_DEVELOPER_BOOTSTRAP_DATABASE_URL")
    expect(await run([])).toContain("--tenant")
    expect(await run(["--tenant", "tenant-x", "--recover", "--space-name", "x"])).toContain("--recover does not")
  } finally {
    process.argv = argv
    process.exitCode = undefined
    vi.unstubAllEnvs()
    stderr.mockRestore()
  }
})

test("--recover: a lost root key is replaced by a new key for the same admin; nothing is revoked, the audit shows it", async () => {
  const receipt = await bootstrapDeveloperTenant(tenantDb(), INPUT)
  const recovered = await recoverDeveloperRootKey(tenantDb(), { tenantId: TENANT, keyName: "root-recovered" })
  expect(recovered).toMatchObject({ tenant_id: TENANT, principal_id: receipt.principal_id, recovered: true })
  expect(recovered.key.token).not.toBe(receipt.key.token)
  expect(recovered.key.capabilities).toEqual(receipt.key.capabilities)

  const app = fixture.appWithEnv(ENV)
  const whoami = await app.request("/v2/whoami", { headers: keyHeaders(recovered.key.token) })
  expect(whoami.status).toBe(200)
  expect(await whoami.json()).toMatchObject({ tenant_id: TENANT, principal: { id: receipt.principal_id, roles: ["tenant_admin"] } })
  // The old key still works until the operator revokes it with the new one.
  expect((await app.request("/v2/whoami", { headers: keyHeaders(receipt.key.token) })).status).toBe(200)
  const revoked = await app.request(`/v2/api-keys/${receipt.key.id}`, { method: "DELETE", headers: keyHeaders(recovered.key.token) })
  expect(revoked.status).toBe(200)
  expect((await app.request("/v2/whoami", { headers: keyHeaders(receipt.key.token) })).status).toBe(401)

  const issued = await fixture.admin.query<{ readonly resource_id: string }>(
    "SELECT resource_id FROM access_events WHERE tenant = $1 AND action = 'api_key.issue'", [TENANT])
  expect(issued.rows.map((row) => row.resource_id)).toEqual(expect.arrayContaining([receipt.key.id, recovered.key.id]))
  const keys = await fixture.admin.query<{ readonly row: string }>("SELECT api_keys::text AS row FROM api_keys WHERE tenant = $1", [TENANT])
  expect(keys.rows.map((row) => row.row).join()).not.toContain(recovered.key.token)
})

test("--recover refuses a tenant without an admin and issues nothing", async () => {
  await expect(recoverDeveloperRootKey(tenantDb(), { tenantId: TENANT, keyName: "root-recovered" }))
    .rejects.toMatchObject({ code: "not_found", status: 404, field: "tenant" })
  const keys = await fixture.admin.query("SELECT 1 FROM api_keys WHERE tenant = $1", [TENANT])
  expect(keys.rows).toEqual([])
})

test("--recover gives the admin's current capabilities, never more", async () => {
  const receipt = await bootstrapDeveloperTenant(tenantDb(), INPUT)
  await fixture.admin.query("UPDATE principals SET capabilities = ARRAY['knowledge:read', 'knowledge:manage'] WHERE id = $1", [receipt.principal_id])
  const recovered = await recoverDeveloperRootKey(tenantDb(), { tenantId: TENANT, keyName: "root-recovered" })
  expect([...recovered.key.capabilities].sort()).toEqual(["knowledge:manage", "knowledge:read"])
})
