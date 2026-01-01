import { afterAll, beforeAll, beforeEach, expect, test } from "vitest"

import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { TREE_ENV, TREE_SPACE } from "./tree-test-support.js"
import { failureOf, ok } from "./write-root-test-support.js"

// Space settings for memory dreaming: `GET/PATCH /v2/spaces/{s}/memory/settings`.
// Alice is the owner, carol is an editor and bob is in another tenant.

const DREAMING_ENV = { ...TREE_ENV, MIRABASE_MEMORY_DREAMING: "on" } as const
const SETTINGS = `/v2/spaces/${TREE_SPACE}/memory/settings`
const OTHER_SPACE = "col-dreaming-other"

type Settings = {
  readonly space_id: string
  readonly memory_dreaming: string
  readonly dormancy: string
  readonly d4: string
  readonly d4_available: boolean
  readonly updated_at?: string
  readonly updated_by_principal_id?: string
}

let fixture: ApiKeyFixture
let app: ApiKeyFixture["app"]
let admin: SeededApiKey
let carol: SeededApiKey

function send(method: string, path: string, token: string, body?: unknown, headers: Readonly<Record<string, string>> = {}): Promise<Response> {
  return Promise.resolve(app.request(path, {
    method, headers: keyHeaders(token, headers), ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }))
}

async function auditActions(): Promise<readonly string[]> {
  const rows = await fixture.admin.query<{ action: string; resource_kind: string; resource_id: string; space_id: string }>(
    "SELECT action, resource_kind, resource_id, space_id FROM access_events WHERE action LIKE 'memory.settings.%' ORDER BY created_at, id",
  )
  for (const row of rows.rows) expect(row).toMatchObject({ resource_kind: "space", resource_id: TREE_SPACE, space_id: TREE_SPACE })
  return rows.rows.map((row) => row.action)
}

beforeAll(async () => {
  fixture = await createApiKeyFixture({ engineEnv: DREAMING_ENV })
  app = fixture.appWithEnv(DREAMING_ENV)
  admin = await fixture.seedKey({ principalId: "principal-alice" })
  carol = await fixture.seedKey({ principalId: "principal-carol" })
  await fixture.admin.query(
    `INSERT INTO collections (id, tenant, name, owner_principal_id) VALUES ($1, 'tenant-acme', 'Other', 'principal-alice')`,
    [OTHER_SPACE],
  )
  await ok(await send("PUT", `/v2/spaces/${TREE_SPACE}/members/principal-carol`, admin.token, { role: "editor" }))
}, 120_000)

afterAll(async () => { await fixture.close() })

beforeEach(async () => {
  await fixture.admin.query("DELETE FROM memory_dream_settings")
  await fixture.admin.query("DELETE FROM access_events WHERE action LIKE 'memory.settings.%'")
})

test("defaults to propose with no updated_* fields and reads write nothing", async () => {
  const body = await ok<Settings>(await send("GET", SETTINGS, admin.token))
  expect(body).toEqual({ space_id: TREE_SPACE, memory_dreaming: "propose", dormancy: "report", d4: "off", d4_available: false })
  expect((await fixture.admin.query("SELECT 1 FROM memory_dream_settings")).rows).toEqual([])
  // An editor who can see the Space can read the settings; the `default` alias works.
  expect(await ok<Settings>(await send("GET", SETTINGS, carol.token))).toEqual(body)
  expect(await ok<Settings>(await send("GET", "/v2/spaces/default/memory/settings", admin.token))).toEqual(body)
})

test("an owner update returns the new settings and who changed them and writes one governance audit row", async () => {
  const changed = await ok<Settings>(await send("PATCH", SETTINGS, admin.token, { memory_dreaming: "off" }))
  expect(changed).toMatchObject({
    space_id: TREE_SPACE, memory_dreaming: "off", dormancy: "report", updated_by_principal_id: "principal-alice",
  })
  expect(changed.updated_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/u)
  expect(await ok<Settings>(await send("GET", SETTINGS, carol.token))).toEqual(changed)
  const back = await ok<Settings>(await send("PATCH", SETTINGS, admin.token, { memory_dreaming: "propose" }))
  expect(back.memory_dreaming).toBe("propose")
  const rows = await fixture.admin.query<{ mode: string; updated_by: string }>("SELECT mode, updated_by FROM memory_dream_settings")
  expect(rows.rows).toEqual([{ mode: "propose", updated_by: "principal-alice" }])
  expect(await auditActions()).toEqual(["memory.settings.update", "memory.settings.update"])
})

test("dormancy tier: an omitted field keeps its value; setting only dormancy on a missing row inserts it with the default memory_dreaming", async () => {
  const applied = await ok<Settings>(await send("PATCH", SETTINGS, admin.token, { dormancy: "apply" }))
  expect(applied).toMatchObject({ memory_dreaming: "propose", dormancy: "apply", updated_by_principal_id: "principal-alice" })
  const off = await ok<Settings>(await send("PATCH", SETTINGS, admin.token, { memory_dreaming: "off" }))
  expect(off).toMatchObject({ memory_dreaming: "off", dormancy: "apply" })
  const both = await ok<Settings>(await send("PATCH", SETTINGS, admin.token, { memory_dreaming: "propose", dormancy: "report" }))
  expect(both).toMatchObject({ memory_dreaming: "propose", dormancy: "report" })
  expect(await ok<Settings>(await send("GET", SETTINGS, carol.token))).toEqual(both)
  const rows = await fixture.admin.query<{ mode: string; dormancy: string | null }>("SELECT mode, dormancy FROM memory_dream_settings")
  expect(rows.rows).toEqual([{ mode: "propose", dormancy: "report" }])
  // A row that only set memory_dreaming leaves the dormancy column NULL, which reads as the default `report`.
  await fixture.admin.query("DELETE FROM memory_dream_settings")
  await ok(await send("PATCH", SETTINGS, admin.token, { memory_dreaming: "off" }))
  expect((await fixture.admin.query("SELECT dormancy FROM memory_dream_settings")).rows).toEqual([{ dormancy: null }])
  expect((await ok<Settings>(await send("GET", SETTINGS, admin.token))).dormancy).toBe("report")
  expect(await failureOf(await send("PATCH", SETTINGS, admin.token, { dormancy: "sleep" })))
    .toMatchObject({ status: 422, code: "validation_error", field: "dormancy" })
  expect(await failureOf(await send("PATCH", SETTINGS, admin.token, {})))
    .toMatchObject({ status: 422, code: "validation_error", field: "memory_dreaming" })
  expect(await auditActions()).toEqual(["memory.settings.update", "memory.settings.update", "memory.settings.update", "memory.settings.update"])
})

test("D4 tier: sending only d4 keeps the other fields, a NULL column reads as off, and auto is still 422", async () => {
  const propose = await ok<Settings>(await send("PATCH", SETTINGS, admin.token, { d4: "propose" }))
  expect(propose).toMatchObject({ memory_dreaming: "propose", dormancy: "report", d4: "propose", d4_available: false })
  const off = await ok<Settings>(await send("PATCH", SETTINGS, admin.token, { memory_dreaming: "off" }))
  expect(off).toMatchObject({ memory_dreaming: "off", d4: "propose" })
  await fixture.admin.query("UPDATE memory_dream_settings SET d4 = NULL")
  expect((await ok<Settings>(await send("GET", SETTINGS, admin.token))).d4).toBe("off")
  expect(await failureOf(await send("PATCH", SETTINGS, admin.token, { d4: "auto" })))
    .toMatchObject({ status: 422, code: "validation_error", field: "d4" })
  expect(await failureOf(await send("PATCH", SETTINGS, admin.token, { memory_dreaming: "auto" })))
    .toMatchObject({ status: 422, code: "validation_error", field: "memory_dreaming" })
})

test("idempotency: a dormancy-only request with a different field is a different input", async () => {
  const headers = { "idempotency-key": "settings-dormancy" }
  const first = await ok<Settings>(await send("PATCH", SETTINGS, admin.token, { dormancy: "apply" }, headers))
  expect(await ok<Settings>(await send("PATCH", SETTINGS, admin.token, { dormancy: "apply" }, headers))).toEqual(first)
  expect((await failureOf(await send("PATCH", SETTINGS, admin.token, { dormancy: "apply", memory_dreaming: "propose" }, headers))).status).toBe(409)
})

test("auto, unknown values and extra fields return 422 and write nothing", async () => {
  const auto = await failureOf(await send("PATCH", SETTINGS, admin.token, { memory_dreaming: "auto" }))
  expect(auto).toMatchObject({ status: 422, code: "validation_error", field: "memory_dreaming", action: "fix_request" })
  for (const body of [{ memory_dreaming: "on" }, {}, { memory_dreaming: "off", agent: "off" }]) {
    expect((await failureOf(await send("PATCH", SETTINGS, admin.token, body))).status, JSON.stringify(body)).toBe(422)
  }
  expect((await fixture.admin.query("SELECT 1 FROM memory_dream_settings")).rows).toEqual([])
  expect(await auditActions()).toEqual([])
})

test("idempotency: the same key and input replays with one audit row; the same key with another input returns 409 conflict", async () => {
  const headers = { "idempotency-key": "settings-1" }
  const first = await ok<Settings>(await send("PATCH", SETTINGS, admin.token, { memory_dreaming: "off" }, headers))
  const replay = await ok<Settings>(await send("PATCH", SETTINGS, admin.token, { memory_dreaming: "off" }, headers))
  expect(replay).toEqual(first)
  expect(await auditActions()).toEqual(["memory.settings.update"])
  const conflict = await failureOf(await send("PATCH", SETTINGS, admin.token, { memory_dreaming: "propose" }, headers))
  expect(conflict).toMatchObject({ status: 409, code: "conflict", action: "use_new_idempotency_key" })
  expect((await ok<Settings>(await send("GET", SETTINGS, admin.token))).memory_dreaming).toBe("off")
})

test("only the owner can update: a visible editor gets 403 and an invisible Space 404; reads need knowledge:read and updates knowledge:manage", async () => {
  expect(await failureOf(await send("PATCH", SETTINGS, carol.token, { memory_dreaming: "off" })))
    .toMatchObject({ status: 403, code: "forbidden" })
  // Carol's default Space is not visible to alice.
  for (const method of ["GET", "PATCH"]) {
    const response = await send(method, "/v2/spaces/col-default-carol/memory/settings", admin.token, method === "PATCH" ? { memory_dreaming: "off" } : undefined)
    expect(await failureOf(response), method).toMatchObject({ status: 404, code: "not_found" })
  }
  const reader = await fixture.seedKey({ principalId: "principal-alice", capabilities: ["knowledge:read"] })
  expect((await failureOf(await send("PATCH", SETTINGS, reader.token, { memory_dreaming: "off" }))).status).toBe(403)
  expect((await send("GET", SETTINGS, reader.token)).status).toBe(200)
  const manager = await fixture.seedKey({ principalId: "principal-alice", capabilities: ["knowledge:manage"] })
  expect((await failureOf(await send("GET", SETTINGS, manager.token))).status).toBe(403)
  expect((await send("PATCH", SETTINGS, manager.token, { memory_dreaming: "off" })).status).toBe(200)
  expect(await auditActions()).toEqual(["memory.settings.update"])
})

test("a key narrowed to another Space gets 404 for reads and updates, the same response as a missing Space", async () => {
  const narrowed = await fixture.seedKey({ principalId: "principal-alice", allowedSpaceIds: [OTHER_SPACE] })
  for (const method of ["GET", "PATCH"]) {
    const response = await send(method, SETTINGS, narrowed.token, method === "PATCH" ? { memory_dreaming: "off" } : undefined)
    expect(await failureOf(response), method).toMatchObject({ status: 404, code: "not_found" })
  }
  expect((await send("PATCH", `/v2/spaces/${OTHER_SPACE}/memory/settings`, narrowed.token, { memory_dreaming: "off" })).status).toBe(200)
  const rows = await fixture.admin.query<{ space_id: string }>("SELECT space_id FROM memory_dream_settings")
  expect(rows.rows).toEqual([{ space_id: OTHER_SPACE }])
})

test("deleting a Space removes its settings row", async () => {
  await ok(await send("PATCH", `/v2/spaces/${OTHER_SPACE}/memory/settings`, admin.token, { memory_dreaming: "off" }))
  await fixture.admin.query("DELETE FROM collections WHERE id = $1", [OTHER_SPACE])
  expect((await fixture.admin.query("SELECT 1 FROM memory_dream_settings")).rows).toEqual([])
  await fixture.admin.query(
    `INSERT INTO collections (id, tenant, name, owner_principal_id) VALUES ($1, 'tenant-acme', 'Other', 'principal-alice')`,
    [OTHER_SPACE],
  )
})

test("with dreaming off on the developer API both routes return the same 404 as an unknown route", async () => {
  const off = fixture.appWithEnv(TREE_ENV)
  for (const method of ["GET", "PATCH"]) {
    const response = await Promise.resolve(off.request(SETTINGS, {
      method, headers: keyHeaders(admin.token), ...(method === "PATCH" ? { body: JSON.stringify({ memory_dreaming: "off" }) } : {}),
    }))
    expect(await failureOf(response), method).toMatchObject({ status: 404, code: "not_found" })
  }
  expect((await fixture.admin.query("SELECT 1 FROM memory_dream_settings")).rows).toEqual([])
})
