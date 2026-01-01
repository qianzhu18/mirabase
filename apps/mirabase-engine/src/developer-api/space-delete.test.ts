import { afterEach, beforeEach, describe, expect, test } from "vitest"

import { MAX_IMPLICIT_SPACES } from "../cloud-api/resources/developer-retrieval-routes.js"
import { sweepDeletedSpaces } from "../cloud-api/space-delete.js"
import { processUntilIdle } from "../ingest.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { errorOf, FILE_ENV, type Json } from "./file-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"

// Deleting a Space (`DELETE /v2/spaces/{id}`), checked by what the caller can observe: the Space disappears at once,
// its slot and storage are returned at once, its content is purged (one batch in the request, the rest in the
// background), and a Space that must not be deleted is kept.

let fixture: ApiKeyFixture
let admin: SeededApiKey
let app: ApiKeyFixture["app"]

beforeEach(async () => {
  fixture = await createApiKeyFixture({ engineEnv: FILE_ENV })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  admin = await fixture.seedKey({ principalId: "principal-alice" })
  app = fixture.appWithEnv(FILE_ENV)
})

afterEach(async () => {
  await fixture.close()
})

function send(method: string, path: string, body?: unknown, token = admin.token, headers: Readonly<Record<string, string>> = {}): Promise<Response> {
  return Promise.resolve(app.request(path, {
    method, headers: keyHeaders(token, headers), ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  }))
}

async function json<T = Json>(response: Response, status = 200): Promise<T> {
  expect(response.status, await response.clone().text()).toBe(status)
  return await response.json() as T
}

async function expectError(response: Response, status: number, code: string): Promise<Json> {
  expect(response.status, await response.clone().text()).toBe(status)
  const error = await errorOf(response)
  expect(error["code"]).toBe(code)
  return error
}

async function createSpace(name: string): Promise<string> {
  return (await json<{ id: string }>(await send("POST", "/v2/spaces", { name }), 201)).id
}

async function writeFile(spaceId: string, path: string, text: string): Promise<string> {
  const response = await send("PUT", `/v2/spaces/${spaceId}/files?path=${encodeURIComponent(path)}`, text, admin.token, { "content-type": "text/markdown" })
  expect([200, 201]).toContain(response.status)
  return ((await response.json()) as { entry: { id: string } }).entry.id
}

async function count(sql: string, params: readonly unknown[]): Promise<number> {
  return (await fixture.admin.query<{ readonly count: number }>(sql, [...params])).rows[0]?.count ?? -1
}

describe("deleting a Space", () => {
  test("disappears at once, returns its slot and storage, and purges its content; a second delete returns 404", async () => {
    const spaceId = await createSpace("要删掉的")
    const first = await writeFile(spaceId, "/notes/a.md", "紫藤计划的第一份纪要\n")
    const second = await writeFile(spaceId, "/notes/b.md", "紫藤计划的第二份纪要\n")
    await send("DELETE", `/v2/spaces/${spaceId}/files?path=${encodeURIComponent("/notes/b.md")}`)
    await processUntilIdle(fixture.engine)
    await json(await send("POST", `/v2/spaces/${spaceId}/snapshots`, { name: "before" }), 201)
    const before = await json<{ data: readonly { id: string }[] }>(await send("GET", "/v2/spaces"))
    expect(before.data.map((space) => space.id)).toContain(spaceId)
    expect(await count("SELECT count(*)::int AS count FROM api_usage_counters WHERE space_id = $1 AND metric = 'storage_bytes'", [spaceId])).toBe(1)

    const receipt = await json<{ space_id: string; deleted: boolean; entries: number }>(await send("DELETE", `/v2/spaces/${spaceId}`))
    // The entry in the trash counts too: its content must also be purged.
    expect(receipt).toEqual({ space_id: spaceId, deleted: true, entries: 2 })

    const after = await json<{ data: readonly { id: string }[] }>(await send("GET", "/v2/spaces"))
    expect(after.data.map((space) => space.id)).not.toContain(spaceId)
    await expectError(await send("GET", `/v2/spaces/${spaceId}`), 404, "not_found")
    await expectError(await send("GET", `/v2/spaces/${spaceId}/files?path=${encodeURIComponent("/notes/a.md")}`), 404, "not_found")
    await expectError(await send("GET", `/v2/entries/${first}`), 404, "not_found")
    await expectError(await send("POST", "/v2/retrieval/search", { query: "紫藤计划", space_ids: [spaceId] }), 404, "not_found")
    const searched = await json<{ data: readonly { entry_id: string }[] }>(await send("POST", "/v2/retrieval/search", { query: "紫藤计划" }))
    expect(searched.data.map((hit) => hit.entry_id)).not.toContain(first)

    // A purge is requested for all content, dependent rows are removed and the storage is taken off the account.
    expect(await count("SELECT count(*)::int AS count FROM entries WHERE id = ANY($1::text[]) AND deletion_mode = 'purge'", [[first, second]])).toBe(2)
    expect(await count("SELECT count(*)::int AS count FROM space_snapshots WHERE space_id = $1", [spaceId])).toBe(0)
    expect(await count("SELECT count(*)::int AS count FROM path_nodes WHERE space_id = $1", [spaceId])).toBe(0)
    expect(await count("SELECT count(*)::int AS count FROM api_usage_counters WHERE space_id = $1 AND metric = 'storage_bytes'", [spaceId])).toBe(0)
    expect(await count("SELECT count(*)::int AS count FROM collections WHERE id = $1 AND state = 'deleted' AND metadata ? 'erased_at'", [spaceId])).toBe(1)
    // The purge jobs run to completion.
    await processUntilIdle(fixture.engine)

    // A second delete is 404, and the audit log has the deletion.
    await expectError(await send("DELETE", `/v2/spaces/${spaceId}`), 404, "not_found")
    const audit = await json<{ data: readonly { action: string; resource_id?: string }[] }>(await send("GET", "/v2/audit/events?limit=50"))
    expect(audit.data.some((event) => event.action === "space.delete")).toBe(true)
  })

  test("the default Space cannot be deleted; a non-owner cannot see the Space; the same idempotency key replays the first receipt", async () => {
    const refused = await expectError(await send("DELETE", `/v2/spaces/${TREE_SPACE}`), 409, "default_space_protected")
    // This error code has a fixed next step (keep the default Space) and a retry does not help.
    expect(refused["remediation"]).toMatchObject({ action: "keep_default_space" })
    expect(refused["retryable"]).toBe(false)
    await expectError(await send("DELETE", "/v2/spaces/default"), 409, "default_space_protected")

    const spaceId = await createSpace("别人删不了")
    await fixture.admin.query(
      `INSERT INTO principals (id, tenant, roles, entitlements, capabilities)
       VALUES ('principal-dora', 'tenant-acme', '{}', '{}', ARRAY['knowledge:read', 'knowledge:write', 'knowledge:manage'])`,
    )
    const editor = await fixture.seedKey({ principalId: "principal-dora", capabilities: ["knowledge:read", "knowledge:write", "knowledge:manage"] })
    await json(await send("PUT", `/v2/spaces/${spaceId}/members/principal-dora`, { role: "editor" }), 200)
    await expectError(await send("DELETE", `/v2/spaces/${spaceId}`, undefined, editor.token), 404, "not_found")

    const first = await json(await send("DELETE", `/v2/spaces/${spaceId}`, undefined, admin.token, { "idempotency-key": "delete-once" }))
    const replay = await json(await send("DELETE", `/v2/spaces/${spaceId}`, undefined, admin.token, { "idempotency-key": "delete-once" }))
    expect(replay).toEqual(first)
    // Member rows are removed; the database requires the owner row to stay.
    expect(await count("SELECT count(*)::int AS count FROM space_acl WHERE space_id = $1 AND role <> 'owner'", [spaceId])).toBe(0)
  })

  test("a Space with a running job is not deleted and returns job_in_flight with that job", async () => {
    const spaceId = await createSpace("有任务在跑")
    await fixture.admin.query(
      `INSERT INTO tree_jobs (tenant, id, space_id, kind, status, principal_id, next_run_at)
       VALUES ('tenant-acme', 'tjb_busy', $1, 'move', 'queued', 'principal-alice', now() + interval '1 hour')`,
      [spaceId],
    )
    const error = await expectError(await send("DELETE", `/v2/spaces/${spaceId}`), 409, "job_in_flight")
    expect(error["job_id"]).toBe("tjb_busy")
    await fixture.admin.query("DELETE FROM tree_jobs WHERE id = 'tjb_busy'")
    await json(await send("DELETE", `/v2/spaces/${spaceId}`))
  })

  test("deleting returns the slot: the limit counts Spaces that are not deleted", async () => {
    // The limit counts every Space of the account that is not deleted, not only those visible to the caller.
    const existing = await count("SELECT count(*)::int AS count FROM collections WHERE tenant = 'tenant-acme' AND deleted = FALSE", [])
    const limited = fixture.appWithEnv({ ...FILE_ENV, MIRABASE_DEVELOPER_TENANT_SPACES: String(existing + 2) })
    const call = (method: string, path: string, body?: unknown): Promise<Response> => Promise.resolve(limited.request(path, {
      method, headers: keyHeaders(admin.token), ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }))
    const made: string[] = []
    for (const name of ["s1", "s2"]) made.push((await json<{ id: string }>(await call("POST", "/v2/spaces", { name }), 201)).id)
    await expectError(await call("POST", "/v2/spaces", { name: "放不下" }), 409, "tenant_limit_reached")
    await json(await call("DELETE", `/v2/spaces/${made[0] ?? ""}`))
    await json(await call("POST", "/v2/spaces", { name: "放得下了" }), 201)
  })
})

describe("background purge", () => {
  test("the request purges only the first batch; the background purges the rest in batches, then removes the paths and sets the marker", async () => {
    const spaceId = await createSpace("内容多的")
    const ids: string[] = []
    for (const name of ["a", "b", "c", "d", "e"]) ids.push(await writeFile(spaceId, `/docs/${name}.md`, `第 ${name} 份\n`))
    await processUntilIdle(fixture.engine)
    // Mark the Space deleted directly to simulate a request whose batch did not finish: the background takes over from
    // here.
    await fixture.admin.query("UPDATE collections SET deleted = TRUE, state = 'deleted', deleted_at = now() WHERE id = $1", [spaceId])
    const pending = (): Promise<number> => count(
      "SELECT count(*)::int AS count FROM entries WHERE collection_id = $1 AND deletion_mode IS DISTINCT FROM 'purge'", [spaceId],
    )
    expect(await pending()).toBe(5)

    expect(await sweepDeletedSpaces(fixture.engine, { batch: 2, force: true })).toBe(2)
    expect(await pending()).toBe(3)
    // Not finished: the paths remain and the erased marker is absent.
    expect(await count("SELECT count(*)::int AS count FROM collections WHERE id = $1 AND metadata ? 'erased_at'", [spaceId])).toBe(0)
    expect(await sweepDeletedSpaces(fixture.engine, { batch: 2, force: true })).toBe(2)
    expect(await sweepDeletedSpaces(fixture.engine, { batch: 2, force: true })).toBe(1)
    expect(await pending()).toBe(0)
    expect(await count("SELECT count(*)::int AS count FROM path_nodes WHERE space_id = $1", [spaceId])).toBe(0)
    expect(await count("SELECT count(*)::int AS count FROM collections WHERE id = $1 AND metadata ? 'erased_at'", [spaceId])).toBe(1)
    // A finished Space is not swept again.
    expect(await sweepDeletedSpaces(fixture.engine, { batch: 2, force: true })).toBe(0)
    await processUntilIdle(fixture.engine)
  })
})

describe("retrieval must name Spaces when there are many", () => {
  test("more visible Spaces than the limit without space_ids returns 422; with space_ids the request succeeds", async () => {
    // The Spaces are inserted directly: creating over 200 through the API is slow and the check only looks at the
    // count.
    await fixture.admin.query(
      `INSERT INTO collections (id, tenant, name, owner_principal_id)
       SELECT 'col-many-' || n, 'tenant-acme', 'many ' || n, 'principal-alice' FROM generate_series(1, $1::int) AS n`,
      [MAX_IMPLICIT_SPACES + 1],
    )
    const error = await expectError(await send("POST", "/v2/retrieval/search", { query: "任何东西" }), 422, "validation_error")
    expect(error["field"]).toBe("space_ids")
    await json(await send("POST", "/v2/retrieval/search", { query: "任何东西", space_ids: ["default"] }))
    await expectError(await send("POST", "/v2/retrieval/context", { task: "任何东西" }), 422, "validation_error")
  })
})
