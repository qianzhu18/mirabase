import { afterEach, beforeEach, describe, expect, test } from "vitest"

import { createMemoryObjectStore, type MemoryObjectStore } from "../object-store/index.js"
import { TenantIdSchema } from "../access/auth/model.js"
import { processUntilIdle } from "../ingest.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { branchClient } from "./branch-test-support.js"
import { errorOf, FILE_ENV, fileClient, type FileClient, type Json } from "./file-test-support.js"
import { TREE_SPACE, TREE_TENANT } from "./tree-test-support.js"

// `copy` in `tree/operations`. Bytes live in an in-memory object store, so the tests can check whether the object
// itself still exists.

const SPACE = `/v2/spaces/${TREE_SPACE}`
const OPERATIONS = `${SPACE}/tree/operations`

let fixture: ApiKeyFixture
let app: ApiKeyFixture["app"]
let store: MemoryObjectStore
let admin: SeededApiKey
let files: FileClient

async function setUp(env: Readonly<Record<string, string>> = {}): Promise<void> {
  store = createMemoryObjectStore()
  fixture = await createApiKeyFixture({
    objectStore: store, captureOriginStore: "object", engineEnv: FILE_ENV,
    searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['agent'] WHERE id = 'principal-editor'")
  admin = await fixture.seedKey({ principalId: "principal-alice" })
  open(env)
}

function open(env: Readonly<Record<string, string>> = {}): void {
  app = fixture.appWithEnv({ ...FILE_ENV, ...env })
  files = fileClient(app, () => admin.token)
}

beforeEach(async () => { await setUp() })

afterEach(async () => { await fixture.close() })

function send(method: string, path: string, body?: unknown, token = admin.token, headers: Readonly<Record<string, string>> = {}): Promise<Response> {
  return Promise.resolve(app.request(path, {
    method, headers: keyHeaders(token, headers), ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }))
}

function copyOp(from: string, to: string): Json {
  return { op: "copy", from, to }
}

function apply(operations: readonly Json[], token = admin.token, headers: Readonly<Record<string, string>> = {}): Promise<Response> {
  return send("POST", OPERATIONS, { operations }, token, headers)
}

type Copies = { copies: { path: string; entry_id: string; source_entry_id: string }[]; delete_batch_id?: string }

async function copied(operations: readonly Json[], token = admin.token, headers: Readonly<Record<string, string>> = {}): Promise<Copies> {
  const response = await apply(operations, token, headers)
  expect(response.status, await response.clone().text()).toBe(200)
  return await response.json() as Copies
}

async function refused(response: Response, status: number, code: string, field?: string): Promise<void> {
  expect(response.status, await response.clone().text()).toBe(status)
  const error = await errorOf(response)
  expect(error["code"]).toBe(code)
  if (field !== undefined) expect(error["field"]).toBe(field)
}

async function usage(metric: string): Promise<number> {
  const rows = await fixture.admin.query<{ used: string }>(
    "SELECT used::text AS used FROM api_usage_counters WHERE space_id = $1 AND metric = $2 ORDER BY window_start DESC LIMIT 1",
    [TREE_SPACE, metric],
  )
  return Number(rows.rows[0]?.used ?? 0)
}

async function treePaths(): Promise<readonly string[]> {
  const response = await send("GET", `${SPACE}/tree?recursive=true&limit=100`)
  const body = await response.json() as { data: { path: string }[] }
  return body.data.map((row) => row.path).sort()
}

async function count(sql: string, params: readonly unknown[] = []): Promise<number> {
  return (await fixture.admin.query<{ count: number }>(`SELECT count(*)::int AS count FROM (${sql}) AS rows`, params)).rows[0]?.count ?? 0
}

async function textOf(path: string): Promise<string> {
  const response = await files.get(path)
  expect(response.status, path).toBe(200)
  return response.text()
}

async function setMember(principalId: string, body: Json): Promise<void> {
  const response = await send("PUT", `${SPACE}/members/${principalId}`, body)
  expect(response.status, await response.clone().text()).toBe(200)
}

const tenantId = TenantIdSchema.parse(TREE_TENANT)

async function objectExists(objectRef: string): Promise<boolean> {
  try {
    await store.readObject({ tenantId, objectRef })
    return true
  } catch {
    return false
  }
}

describe("copy", () => {
  test("file: the new Entry shares the original, takes the new name as title, starts its history at this version and keeps labels and memory_exclude", async () => {
    await files.write("/a.md", "first\n")
    const source = await files.write("/a.md", "second\n")
    await fixture.admin.query("UPDATE entries SET labels = ARRAY['keep'], memory_exclude = TRUE WHERE id = $1", [source.entry.id])
    const body = await copied([copyOp("/a.md", "/dir/b.md")])
    expect(body.copies).toEqual([{ path: "/dir/b.md", entry_id: expect.any(String) as string, source_entry_id: source.entry.id }])
    const copyId = body.copies[0]?.entry_id ?? ""
    expect(copyId).not.toBe(source.entry.id)
    expect(await textOf("/dir/b.md")).toBe("second\n")
    expect(await textOf("/a.md")).toBe("second\n")
    const meta = await (await files.get("/dir/b.md", "&view=meta")).json() as Json & { title: string; file: Json; knowledge: Json }
    expect(meta).toMatchObject({ title: "b.md", file: { path: "/dir/b.md" }, knowledge: { state: "readable" } })
    expect((await (await send("GET", `/v2/entries/${copyId}/versions`)).json() as { data: unknown[] }).data).toHaveLength(1)
    const row = (await fixture.admin.query<{ labels: string[]; memory_exclude: boolean; owner_actor: string }>(
      "SELECT labels, memory_exclude, owner_actor FROM entries WHERE id = $1", [copyId],
    )).rows[0]
    expect(row).toEqual({ labels: ["keep"], memory_exclude: true, owner_actor: "user" })
    const refs = await fixture.admin.query<{ object_ref: string }>(
      `SELECT DISTINCT c.object_ref FROM captures c JOIN entries e ON e.latest_version_id = c.version_id WHERE e.id = ANY($1::text[])`,
      [[copyId, source.entry.id]],
    )
    expect(refs.rows).toHaveLength(1)
    // The copy goes through the full processing pipeline.
    expect(await count("SELECT 1 FROM jobs WHERE entry_id = $1 AND stage = 'parse'", [copyId])).toBe(1)
    await processUntilIdle(fixture.engine)
    expect((await (await files.get("/dir/b.md", "&view=meta")).json() as { knowledge: Json }).knowledge["state"]).toBe("indexed")
  })

  test("directory: the whole subtree is copied, empty directories included; the source is unchanged; each file gets one create event", async () => {
    await files.write("/src/one.md", "1")
    await files.write("/src/deep/two.md", "2")
    await send("POST", OPERATIONS, { operations: [{ op: "mkdir", path: "/src/empty" }] })
    const tree = await send("GET", `${SPACE}/tree`)
    const { changes_cursor: cursor } = await tree.json() as { changes_cursor: string }
    const body = await copied([copyOp("/src", "/dst/copy")])
    expect(body.copies.map((item) => item.path).sort()).toEqual(["/dst/copy/deep/two.md", "/dst/copy/one.md"])
    expect(await treePaths()).toEqual([
      "/dst", "/dst/copy", "/dst/copy/deep", "/dst/copy/deep/two.md", "/dst/copy/empty", "/dst/copy/one.md",
      "/src", "/src/deep", "/src/deep/two.md", "/src/empty", "/src/one.md",
    ])
    expect(await textOf("/dst/copy/deep/two.md")).toBe("2")
    const feed = await (await send("GET", `${SPACE}/changes?cursor=${cursor}`)).json() as { data: { op: string; entry_id: string; path?: string }[] }
    expect(feed.data.map((event) => [event.op, event.path]).sort()).toEqual([
      ["create", "/dst/copy/deep/two.md"], ["create", "/dst/copy/one.md"],
    ])
    expect(new Set(feed.data.map((event) => event.entry_id))).toEqual(new Set(body.copies.map((item) => item.entry_id)))
  })

  test("an occupied to, a copy into its own subtree and a missing source are errors that write nothing; the same idempotency key replays the same copies", async () => {
    await files.write("/x/a.md", "a")
    await files.write("/taken.md", "t")
    const before = await count("SELECT 1 FROM entries")
    await refused(await apply([copyOp("/x/a.md", "/taken.md")]), 409, "path_conflict", "operations[0].to")
    await refused(await apply([copyOp("/x", "/x")]), 409, "path_conflict", "operations[0].to")
    await refused(await apply([copyOp("/x", "/x/inner")]), 409, "copy_into_descendant", "operations[0].to")
    await refused(await apply([copyOp("/nope.md", "/y.md")]), 404, "not_found", "operations[0].from")
    await refused(await apply([copyOp("/x/a.md", "/taken.md/b.md")]), 409, "not_a_directory", "operations[0].to")
    // All or nothing: the second operation fails, so the first copy does not exist either.
    await refused(await apply([copyOp("/x/a.md", "/ok.md"), copyOp("/x/a.md", "/taken.md")]), 409, "path_conflict", "operations[1].to")
    expect(await count("SELECT 1 FROM entries")).toBe(before)
    expect(await treePaths()).toEqual(["/taken.md", "/x", "/x/a.md"])

    const first = await copied([copyOp("/x/a.md", "/once.md")], admin.token, { "idempotency-key": "copy-once" })
    const again = await copied([copyOp("/x/a.md", "/once.md")], admin.token, { "idempotency-key": "copy-once" })
    expect(again).toEqual(first)
    expect(await count("SELECT 1 FROM entries")).toBe(before + 1)
  })

  test("shares the 200-node budget with delete; branch returns 422", async () => {
    await send("POST", OPERATIONS, { operations: [{ op: "mkdir", path: "/big" }] })
    await fixture.admin.query(
      `INSERT INTO path_nodes (tenant, id, space_id, parent_id, name, name_key, kind, ancestor_ids)
       SELECT n.tenant, 'seed' || i, n.space_id, n.id, 'c' || i, 'c' || i, 'dir', ARRAY[n.id]
         FROM path_nodes n, generate_series(1, 200) AS i WHERE n.name = 'big'`)
    await refused(await apply([copyOp("/big", "/big2")]), 409, "subtree_too_large", "operations[0].from")
    await fixture.admin.query("DELETE FROM path_nodes WHERE id = 'seed200'")
    expect((await copied([copyOp("/big", "/big2")])).copies).toEqual([])
    const branch = await branchClient(() => app, () => admin.token).create("copy")
    await refused(await send("POST", `${OPERATIONS}?branch=${branch.id}`, { operations: [copyOp("/big", "/big3")] }), 422, "validation_error")
  })

  test("the write root applies to to: a source outside it can be copied in, and copying out returns 403", async () => {
    await files.write("/team/in.md", "inside")
    await files.write("/outside.md", "outside")
    await setMember("principal-carol", { role: "editor", write_root: "/team" })
    const carol = await fixture.seedKey({ principalId: "principal-carol" })
    const body = await copied([copyOp("/outside.md", "/team/copied.md")], carol.token)
    expect(body.copies).toHaveLength(1)
    await refused(await apply([copyOp("/team/in.md", "/leak.md")], carol.token), 403, "outside_write_root", "operations[0].to")
    await refused(await apply([copyOp("/team", "/team2")], carol.token), 403, "outside_write_root", "operations[0].to")
  })

  test("a proposal-mode Agent copies another member's file regardless of write_mode, owns the copy and edits it without a proposal", async () => {
    await files.write("/shared.md", "owner's")
    await setMember("principal-editor", { role: "editor" })
    const agent = await fixture.seedKey({ principalId: "principal-editor" })
    const agentFiles = fileClient(app, () => agent.token)
    expect((await agentFiles.put("/shared.md", "agent edit")).status).toBe(403)
    const body = await copied([copyOp("/shared.md", "/mine.md")], agent.token)
    const owner = (await fixture.admin.query<{ owner_actor: string }>("SELECT owner_actor FROM entries WHERE id = $1", [body.copies[0]?.entry_id])).rows[0]
    expect(owner?.owner_actor).toBe("agent:principal-editor")
    expect((await agentFiles.put("/mine.md", "agent edit")).status).toBe(200)
    expect(await textOf("/shared.md")).toBe("owner's")
  })

  test("quota counts logical bytes: 1 write plus its size per file; over quota returns 429 and writes nothing", async () => {
    await files.write("/q/a.md", "12345")
    await files.write("/q/b.md", "1234567890")
    const writes = await usage("writes")
    const bytes = await usage("storage_bytes")
    await copied([copyOp("/q", "/q2")])
    expect(await usage("writes")).toBe(writes + 2)
    expect(await usage("storage_bytes")).toBe(bytes + 15)

    open({ MIRABASE_DEVELOPER_SPACE_STORAGE_BYTES: String(bytes + 15 + 14) })
    const before = await count("SELECT 1 FROM entries")
    await refused(await apply([copyOp("/q", "/q3")]), 429, "quota_exceeded")
    expect(await count("SELECT 1 FROM entries")).toBe(before)
    expect(await usage("storage_bytes")).toBe(bytes + 15)
  })

  test("purging the source and the copy separately returns each one's counts to zero; the original is deleted after the last reference is gone", async () => {
    const source = await files.write("/p.md", "purge me")
    const body = await copied([copyOp("/p.md", "/p-copy.md")])
    const copyId = body.copies[0]?.entry_id ?? ""
    expect(await usage("storage_bytes")).toBe(16)
    const ref = (await fixture.admin.query<{ object_ref: string }>(
      "SELECT c.object_ref FROM captures c JOIN entries e ON e.latest_version_id = c.version_id WHERE e.id = $1", [copyId],
    )).rows[0]?.object_ref ?? ""
    expect(await objectExists(ref)).toBe(true)

    expect((await send("POST", `/v2/entries/${source.entry.id}/purge`)).status).toBe(202)
    await processUntilIdle(fixture.engine)
    expect(await usage("storage_bytes")).toBe(8)
    expect(await objectExists(ref)).toBe(true)
    expect(await textOf("/p-copy.md")).toBe("purge me")

    expect((await send("POST", `/v2/entries/${copyId}/purge`)).status).toBe(202)
    await processUntilIdle(fixture.engine)
    expect(await usage("storage_bytes")).toBe(0)
    expect(await objectExists(ref)).toBe(false)
  })
})
