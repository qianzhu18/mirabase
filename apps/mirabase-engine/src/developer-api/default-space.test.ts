import { afterEach, beforeEach, expect, test } from "vitest"

import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { errorOf, FILE_ENV, fileClient } from "./file-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"

// `/v2/spaces/default/...`: writing must not require a Space id.

const OTHER_SPACE = "col-alias-other"
const DEFAULT_FILES = "/v2/spaces/default/files"

let fixture: ApiKeyFixture
let app: ApiKeyFixture["app"]
let admin: SeededApiKey

beforeEach(async () => {
  fixture = await createApiKeyFixture({
    engineEnv: FILE_ENV, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  await fixture.admin.query("INSERT INTO collections (id, tenant, name, owner_principal_id) VALUES ($1, 'tenant-acme', 'other', 'principal-alice')", [OTHER_SPACE])
  admin = await fixture.seedKey({ principalId: "principal-alice" })
  app = fixture.appWithEnv(FILE_ENV)
})

afterEach(async () => {
  await fixture.close()
})

function get(path: string, token = admin.token): Response | Promise<Response> {
  return app.request(path, { headers: keyHeaders(token) })
}

test("default resolves to the caller's own default Space for writes, reads, lists and changes, and responses carry the real Space id", async () => {
  const files = fileClient(app, () => admin.token, DEFAULT_FILES)
  const write = await files.write("/notes/plan.md", "预算方案\n")
  const spaces = fileClient(app, () => admin.token)
  expect(await (await spaces.get("/notes/plan.md")).text()).toBe("预算方案\n")
  expect(write.entry).toMatchObject({ space_id: TREE_SPACE })
  expect(await (await files.get("/notes/plan.md")).text()).toBe("预算方案\n")

  const tree = await get("/v2/spaces/default/tree?recursive=true")
  expect((await tree.json() as { data: readonly { path: string }[] }).data.map((node) => node.path)).toContain("/notes/plan.md")
  expect((await get("/v2/spaces/default/changes")).status).toBe(200)
  expect(await (await get("/v2/spaces/default")).json()).toMatchObject({ id: TREE_SPACE, is_default: true })
})

test("a key narrowed to one Space resolves to that Space even when it is not the principal's default Space", async () => {
  const narrow = await fixture.seedKey({ principalId: "principal-alice", allowedSpaceIds: [OTHER_SPACE] })
  const write = await fileClient(app, () => narrow.token, DEFAULT_FILES).write("/a.md", "x\n")
  expect(write.entry).toMatchObject({ space_id: OTHER_SPACE })
})

test("no default Space and more than one visible: 404 pointing at space_id, without choosing for the caller", async () => {
  await fixture.admin.query("INSERT INTO collections (id, tenant, name, owner_principal_id) VALUES ('col-alias-third', 'tenant-acme', 'third', 'principal-alice')")
  const narrow = await fixture.seedKey({ principalId: "principal-alice", allowedSpaceIds: [OTHER_SPACE, "col-alias-third"] })
  const response = await get(`${DEFAULT_FILES}?path=/a.md`, narrow.token)
  expect(response.status).toBe(404)
  expect(await errorOf(response)).toMatchObject({ code: "not_found", field: "space_id", remediation: { action: "check_identifier" } })
})

test("an agent has no Space of its own: a single visible Space is used, and none is 404", async () => {
  await fixture.admin.query("INSERT INTO principals (id, tenant, roles, capabilities) VALUES ('principal-alias-agent', 'tenant-acme', ARRAY['agent'], ARRAY['knowledge:read'])")
  const agent = await fixture.seedKey({ principalId: "principal-alias-agent", capabilities: ["knowledge:read"] })
  expect((await get("/v2/spaces/default", agent.token)).status).toBe(404)
  await fixture.admin.query("INSERT INTO space_acl (tenant, space_id, principal_id, role) VALUES ('tenant-acme', $1, 'principal-alias-agent', 'viewer')", [OTHER_SPACE])
  expect(await (await get("/v2/spaces/default", agent.token)).json()).toMatchObject({ id: OTHER_SPACE })
})

test("without credentials the response is 401 with no Space lookup, and rate limiting still counts", async () => {
  expect((await app.request("/v2/spaces/default")).status).toBe(401)
  expect((await get("/v2/spaces/default")).headers.get("ratelimit-limit")).toBe("1200")
})

test("with the switch off the word is not an alias", async () => {
  const off = await fixture.app.request("/v2/spaces/default/files?path=/a.md", { headers: keyHeaders(admin.token) })
  expect(off.status).toBe(404)
})

// A principal created by `POST /v2/principals` has no Space, and its first Space must satisfy the invariant that a
// principal with Spaces has exactly one default.
async function newUser(): Promise<{ readonly id: string; readonly token: string }> {
  const created = await app.request("/v2/principals", {
    method: "POST", headers: keyHeaders(admin.token),
    body: JSON.stringify({ kind: "human", grant_capabilities: ["knowledge:read", "knowledge:write", "knowledge:manage"] }),
  })
  expect(created.status, await created.clone().text()).toBe(201)
  const principal = await created.json() as { id: string }
  const key = await fixture.seedKey({ principalId: principal.id, capabilities: ["knowledge:read", "knowledge:write", "knowledge:manage"] })
  return { id: principal.id, token: key.token }
}

function createSpace(token: string, name: string): Response | Promise<Response> {
  return app.request("/v2/spaces", { method: "POST", headers: keyHeaders(token), body: JSON.stringify({ name }) })
}

test("the first Space of an API-created user is its default Space, the second is not, and default resolves to the first", async () => {
  const user = await newUser()
  const first = await createSpace(user.token, "home")
  expect(first.status, await first.clone().text()).toBe(201)
  const home = await first.json() as { id: string; is_default: boolean }
  expect(home.is_default).toBe(true)
  const second = await createSpace(user.token, "work")
  expect(second.status, await second.clone().text()).toBe(201)
  expect(await second.json()).toMatchObject({ is_default: false })
  expect(await (await get("/v2/spaces/default", user.token)).json()).toMatchObject({ id: home.id, is_default: true })
  const write = await fileClient(app, () => user.token, DEFAULT_FILES).write("/a.md", "x\n")
  expect(write.entry).toMatchObject({ space_id: home.id })
})

test("one user creating its first two Spaces concurrently: both succeed and exactly one is the default", async () => {
  const user = await newUser()
  const responses = await Promise.all([createSpace(user.token, "one"), createSpace(user.token, "two")])
  expect(responses.map((response) => response.status)).toEqual([201, 201])
  const spaces = await Promise.all(responses.map((response) => response.json() as Promise<{ is_default: boolean }>))
  expect(spaces.filter((space) => space.is_default)).toHaveLength(1)
})

test("a user that already has a default Space creates a non-default one", async () => {
  const created = await createSpace(admin.token, "extra")
  expect(created.status, await created.clone().text()).toBe(201)
  expect(await created.json()).toMatchObject({ is_default: false })
})
