import { createHash } from "node:crypto"

import { afterEach, beforeEach, describe, expect, test } from "vitest"

import { createMemoryObjectStore, type MemoryObjectStore } from "../object-store/index.js"
import { MULTIPART_THRESHOLD_BYTES } from "../object-store/validation.js"
import { processUntilIdle } from "../ingest.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { errorOf, FILE_ENV, fileUrl, type Json } from "./file-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"

// Three attributes stored on the entry together with a file write: when the source event occurred, the caller's
// metadata, and whether it takes part in memory distillation (`cloud-api/entry-attributes.ts`). Real routes, a real key
// and a real database. The one rule: a given value changes the attribute and an omitted one leaves it alone.

const SPACE = `/v2/spaces/${TREE_SPACE}`
const SEARCH = "/v2/retrieval/search"
const MEMBERS = `${SPACE}/members`

type Entry = {
  readonly id: string
  readonly metadata: Json
  readonly occurred_at?: string
  readonly memory_exclude: boolean
}
type Write = { readonly entry: Entry; readonly version_id: string; readonly version_created: boolean }

let fixture: ApiKeyFixture
let objectStore: MemoryObjectStore
let app: ApiKeyFixture["app"]
let admin: SeededApiKey

beforeEach(async () => {
  objectStore = createMemoryObjectStore()
  fixture = await createApiKeyFixture({
    engineEnv: FILE_ENV, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(), objectStore,
    engineOverrides: {
      reranker: {
        model: "test-rerank",
        async rerank(_query, candidates) {
          return candidates.map((_candidate, index) => ({ index, score: 1 - index * 0.01 }))
        },
      },
    },
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  admin = await fixture.seedKey({ principalId: "principal-alice" })
  app = fixture.appWithEnv(FILE_ENV)
})

afterEach(async () => {
  await fixture.close()
})

function query(input: Readonly<Record<string, string>>): string {
  return Object.entries(input).map(([key, value]) => `&${key}=${encodeURIComponent(value)}`).join("")
}

function put(path: string, body: string, params: Readonly<Record<string, string>> = {}, headers: Readonly<Record<string, string>> = {}, token = admin.token): Promise<Response> {
  return Promise.resolve(app.request(fileUrl(path, query(params)), {
    method: "PUT", headers: keyHeaders(token, { "content-type": "text/markdown", ...headers }), body,
  }))
}

function send(method: string, path: string, body?: unknown, headers: Readonly<Record<string, string>> = {}, token = admin.token): Promise<Response> {
  return Promise.resolve(app.request(path, {
    method, headers: keyHeaders(token, headers), ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }))
}

async function json<T = Json>(response: Response, status = 200): Promise<T> {
  expect(response.status, await response.clone().text()).toBe(status)
  return await response.json() as T
}

async function expectError(response: Response, status: number, code: string, field?: string): Promise<void> {
  expect(response.status, await response.clone().text()).toBe(status)
  const error = await errorOf(response)
  expect(error["code"]).toBe(code)
  if (field !== undefined) expect(error["field"]).toBe(field)
}

const entryOf = async (id: string): Promise<Entry> => json<Entry>(await send("GET", `/v2/entries/${id}`))
const versions = async (id: string): Promise<number> =>
  (await fixture.admin.query("SELECT 1 FROM versions WHERE entry_id = $1", [id])).rows.length
const found = async (filter: Json): Promise<readonly string[]> => {
  const body = await json<{ data: readonly { entry_id: string }[] }>(await send("POST", SEARCH, { query: "蓝莓协议", filter }))
  return [...new Set(body.data.map((hit) => hit.entry_id))].sort()
}

describe("occurred_at, metadata and memory_exclude on PUT files", () => {
  test("given on create: the entry in the receipt has them, and retrieval filters follow at once and after processing", async () => {
    const write = await json<Write>(await put("/cam/clip-1.md", "蓝莓协议的现场记录\n", {
      occurred_at: "2024-03-05T10:00:00+08:00", metadata: JSON.stringify({ device: "cam-01", tags: ["door", "night"] }), memory_exclude: "true",
    }), 201)
    // Time zones are normalized to UTC: the same instant reads back the same in whatever zone it was written.
    expect(write.entry.occurred_at).toBe("2024-03-05T02:00:00.000Z")
    expect(write.entry.metadata).toEqual({ device: "cam-01", tags: ["door", "night"] })
    expect(write.entry.memory_exclude).toBe(true)

    const other = await json<Write>(await put("/cam/clip-2.md", "蓝莓协议的另一段记录\n"), 201)
    expect(other.entry.occurred_at).toBeUndefined()
    expect(other.entry.metadata).toEqual({})
    expect(other.entry.memory_exclude).toBe(false)

    const expectFilters = async (): Promise<void> => {
      expect(await found({ metadata: { device: "cam-01" } })).toEqual([write.entry.id])
      expect(await found({ metadata: { tags: { any: ["night"] } } })).toEqual([write.entry.id])
      expect(await found({ occurred_to: "2024-12-31T00:00:00Z" })).toEqual([write.entry.id])
      // Without an occurrence time the write time is used.
      expect(await found({ occurred_from: "2025-01-01T00:00:00Z" })).toEqual([other.entry.id])
    }
    await expectFilters()
    await processUntilIdle(fixture.engine)
    await expectFilters()
  })

  test("overwrite: omitted attributes stay and given ones are replaced; adding an occurrence time to the same bytes creates no version", async () => {
    const first = await json<Write>(await put("/cam/log.md", "蓝莓协议第一版\n", {
      occurred_at: "2024-03-05T02:00:00Z", metadata: JSON.stringify({ device: "cam-01" }),
    }), 201)
    const id = first.entry.id
    await processUntilIdle(fixture.engine)

    // Only the content changes: occurrence time and metadata stay.
    const second = await json<Write>(await put("/cam/log.md", "蓝莓协议第二版\n"))
    expect(second.version_created).toBe(true)
    expect(second.entry.occurred_at).toBe("2024-03-05T02:00:00.000Z")
    expect(second.entry.metadata).toEqual({ device: "cam-01" })

    // Metadata is replaced as a whole, with the same meaning as `metadata` in PATCH /v2/entries/{id}.
    const third = await json<Write>(await put("/cam/log.md", "蓝莓协议第三版\n", { metadata: JSON.stringify({ site: "north" }), memory_exclude: "true" }))
    expect(third.entry.metadata).toEqual({ site: "north" })
    expect(third.entry.occurred_at).toBe("2024-03-05T02:00:00.000Z")
    expect(third.entry.memory_exclude).toBe(true)
    expect(await versions(id)).toBe(3)

    // The same bytes with only a time added: 200, no new version, and the time is changed.
    const same = await json<Write>(await put("/cam/log.md", "蓝莓协议第三版\n", { occurred_at: "2023-01-01T00:00:00Z", memory_exclude: "false" }))
    expect(same.version_created).toBe(false)
    expect(same.entry.occurred_at).toBe("2023-01-01T00:00:00.000Z")
    expect(same.entry.memory_exclude).toBe(false)
    expect(await versions(id)).toBe(3)

    await processUntilIdle(fixture.engine)
    expect(await found({ metadata: { site: "north" } })).toEqual([id])
    expect(await found({ metadata: { device: "cam-01" } })).toEqual([])
    expect(await found({ occurred_to: "2023-06-01T00:00:00Z" })).toEqual([id])
  })

  test("a bad value is 422 pointing at the parameter and nothing is stored", async () => {
    await expectError(await put("/bad.md", "x", { occurred_at: "2024-03-05 10:00" }), 422, "validation_error", "occurred_at")
    // A time without a zone does not identify an instant.
    await expectError(await put("/bad.md", "x", { occurred_at: "2024-03-05T10:00:00" }), 422, "validation_error", "occurred_at")
    await expectError(await put("/bad.md", "x", { memory_exclude: "yes" }), 422, "validation_error", "memory_exclude")
    await expectError(await put("/bad.md", "x", { metadata: "device=cam" }), 422, "validation_error", "metadata")
    await expectError(await put("/bad.md", "x", { metadata: JSON.stringify(["a"]) }), 422, "validation_error", "metadata")
    await expectError(await put("/bad.md", "x", { metadata: JSON.stringify({ "mirabase.mode": "755" }) }), 422, "validation_error", "metadata")
    await expectError(await put("/bad.md", "x", { metadata: JSON.stringify({ Device: "cam" }) }), 422, "validation_error", "metadata")
    expect((await app.request(fileUrl("/bad.md"), { method: "HEAD", headers: keyHeaders(admin.token) })).status).toBe(404)
  })

  test("rejected on a branch: a branch file has no entry before merge", async () => {
    await json(await send("POST", `${SPACE}/branches`, { name: "attr-branch" }), 201)
    await expectError(await put("/b.md", "x", { branch: "attr-branch", occurred_at: "2024-03-05T02:00:00Z" }), 422, "validation_error", "occurred_at")
    await expectError(await put("/b.md", "x", { branch: "attr-branch", memory_exclude: "true" }), 422, "validation_error", "memory_exclude")
  })

  test("the idempotency key covers the three attributes: an identical resend is a replay and changed metadata is another request", async () => {
    const params = { metadata: JSON.stringify({ device: "cam-01" }), occurred_at: "2024-03-05T02:00:00Z" }
    const key = { "idempotency-key": "attr-put-1" }
    const first = await json<Write>(await put("/idem.md", "一\n", params, key), 201)
    const replay = await json<Write>(await put("/idem.md", "一\n", params, key), 201)
    expect(replay.version_id).toBe(first.version_id)
    // Key order and time zone notation are not differences.
    const reordered = { occurred_at: "2024-03-05T10:00:00+08:00", metadata: JSON.stringify({ device: ["cam-01"] }) }
    expect((await put("/idem.md", "一\n", reordered, key)).status).toBe(201)
    expect((await put("/idem.md", "一\n", { ...params, metadata: JSON.stringify({ device: "cam-02" }) }, key)).status).toBe(409)
    expect(await versions(first.entry.id)).toBe(1)
  })

  test("a write converted into a proposal cannot carry them: the entry belongs to someone else and a proposal carries only content", async () => {
    const owned = await json<Write>(await put("/shared.md", "主人写的\n", { metadata: JSON.stringify({ owner: "alice" }) }), 201)
    await fixture.admin.query(
      "UPDATE principals SET roles = ARRAY['agent'], capabilities = ARRAY['knowledge:read', 'knowledge:write'] WHERE id = 'principal-agent'",
    )
    await json(await send("PUT", `${MEMBERS}/principal-agent`, { role: "editor" }))
    const agent = await fixture.seedKey({ principalId: "principal-agent", capabilities: ["knowledge:read", "knowledge:write"] })
    const proposal = { prefer: "handling=proposal" }
    await expectError(
      await put("/shared.md", "Agent 想改\n", { metadata: JSON.stringify({ owner: "agent" }) }, proposal, agent.token), 422, "validation_error", "metadata",
    )
    await expectError(await put("/shared.md", "Agent 想改\n", { memory_exclude: "true" }, proposal, agent.token), 422, "validation_error", "memory_exclude")
    // Without them the write becomes a proposal as usual, and the owner's metadata is untouched.
    expect((await put("/shared.md", "Agent 想改\n", {}, proposal, agent.token)).status).toBe(202)
    expect((await entryOf(owned.entry.id)).metadata).toEqual({ owner: "alice" })
    // A file the agent creates belongs to it and can carry them.
    const own = await json<Write>(await put("/agent/note.md", "Agent 自己的\n", { metadata: JSON.stringify({ kind: "scratch" }), memory_exclude: "true" }, {}, agent.token), 201)
    expect(own.entry.metadata).toEqual({ kind: "scratch" })
    expect(own.entry.memory_exclude).toBe(true)
  })
})

describe("each item of files/batch", () => {
  type BatchResult = { readonly status: number; readonly write?: Write; readonly error?: Json }
  const batch = async (items: readonly Json[], suffix = "", headers: Readonly<Record<string, string>> = {}): Promise<Response> =>
    send("POST", `${SPACE}/files/batch${suffix}`, { items }, headers)

  test("one set per item: each carries its own time and metadata, and an item without them gets none", async () => {
    const items = [
      { op: "put", path: "/batch/a.md", content: "蓝莓协议甲\n", occurred_at: "2024-03-05T02:00:00Z", metadata: { device: "cam-01" } },
      { op: "put", path: "/batch/b.md", content: "蓝莓协议乙\n", occurred_at: "2024-03-06T02:00:00Z", metadata: { device: "cam-02" }, memory_exclude: true },
      { op: "put", path: "/batch/c.md", content: "蓝莓协议丙\n" },
    ]
    const key = { "idempotency-key": "attr-batch-1" }
    const body = await json<{ data: readonly BatchResult[] }>(await batch(items, "", key))
    expect(body.data.map((item) => item.status)).toEqual([201, 201, 201])
    const [a, b, c] = body.data.map((item) => item.write?.entry)
    expect([a?.occurred_at, a?.metadata, a?.memory_exclude]).toEqual(["2024-03-05T02:00:00.000Z", { device: "cam-01" }, false])
    expect([b?.occurred_at, b?.metadata, b?.memory_exclude]).toEqual(["2024-03-06T02:00:00.000Z", { device: "cam-02" }, true])
    expect([c?.occurred_at, c?.metadata, c?.memory_exclude]).toEqual([undefined, {}, false])
    expect(await found({ metadata: { device: "cam-02" } })).toEqual([b?.id])
    // An identical resend is a replay; changing one item's metadata makes another request.
    expect((await batch(items, "", key)).status).toBe(200)
    const changed = [{ ...items[0], metadata: { device: "cam-09" } }, items[1], items[2]]
    expect((await batch(changed as readonly Json[], "", key)).status).toBe(409)
  })

  test("a bad value is 422 for the whole batch; on a branch only that item is 422 and the rest are written", async () => {
    await expectError(await batch([{ op: "put", path: "/x.md", content: "x", occurred_at: "yesterday" }]), 422, "validation_error")
    await expectError(await batch([{ op: "delete", path: "/x.md", metadata: { a: "b" } }]), 422, "validation_error")
    await json(await send("POST", `${SPACE}/branches`, { name: "attr-batch-branch" }), 201)
    const body = await json<{ data: readonly BatchResult[] }>(await batch([
      { op: "put", path: "/br/a.md", content: "x", metadata: { a: "b" } },
      { op: "put", path: "/br/b.md", content: "y" },
    ], "?branch=attr-batch-branch"))
    expect(body.data.map((item) => item.status)).toEqual([422, 201])
    expect(body.data[0]?.error).toMatchObject({ code: "validation_error", field: "items[0].metadata" })
  })
})

describe("completing a multipart upload", () => {
  const SIZE = MULTIPART_THRESHOLD_BYTES + 10
  const BYTES = Buffer.alloc(SIZE, 7)

  async function upload(path: string): Promise<{ readonly id: string; readonly parts: readonly Json[] }> {
    const created = await json<{ id: string; part_size: number }>(await send("POST", `${SPACE}/uploads`, {
      path, size: SIZE, media_type: "application/pdf", checksum_sha256: createHash("sha256").update(BYTES).digest("base64"),
    }), 201)
    const row = (await fixture.admin.query<{ multipart_upload_id: string }>("SELECT multipart_upload_id FROM upload_ledger WHERE id = $1", [created.id])).rows[0]
    if (row === undefined) throw new Error("no ledger row")
    const parts: Json[] = []
    for (let index = 0; index * created.part_size < BYTES.byteLength; index += 1) {
      const slice = BYTES.subarray(index * created.part_size, (index + 1) * created.part_size)
      const { eTag } = await objectStore.putMultipartPart({ multipartUploadId: row.multipart_upload_id, partNumber: index + 1, bytes: slice })
      parts.push({ part_number: index + 1, etag: eTag })
    }
    return { id: created.id, parts }
  }

  test("given at completion they land on the file's entry; a bad value is 422 and the upload stays open", async () => {
    const { id, parts } = await upload("/video/a.pdf")
    await expectError(await send("POST", `/v2/uploads/${id}/complete`, { parts, occurred_at: "2024-03-05" }), 422, "validation_error")
    await expectError(await send("POST", `/v2/uploads/${id}/complete`, { parts, metadata: { "mirabase.x": "1" } }), 422, "validation_error")
    const status = async (): Promise<string | undefined> =>
      (await fixture.admin.query<{ status: string }>("SELECT status FROM upload_ledger WHERE id = $1", [id])).rows[0]?.status
    expect(await status()).toBe("pending")
    const done = await json<Write>(await send("POST", `/v2/uploads/${id}/complete`, {
      parts, occurred_at: "2024-03-05T02:00:00Z", metadata: { device: "cam-01" }, memory_exclude: true,
    }))
    expect(done.entry.occurred_at).toBe("2024-03-05T02:00:00.000Z")
    expect(done.entry.metadata).toEqual({ device: "cam-01" })
    expect(done.entry.memory_exclude).toBe(true)
    expect(await status()).toBe("completed")
  })
})

describe("occurred_at on PATCH /v2/entries/{id}", () => {
  test("change, clear and resend unchanged: no new version, and filters follow", async () => {
    const write = await json<Write>(await put("/time.md", "蓝莓协议的时间\n"), 201)
    const id = write.entry.id
    await processUntilIdle(fixture.engine)
    const patch = async (body: Json): Promise<Entry> => json<Entry>(await send("PATCH", `/v2/entries/${id}`, body))

    expect((await patch({ occurred_at: "2022-05-01T08:00:00+08:00" })).occurred_at).toBe("2022-05-01T00:00:00.000Z")
    await processUntilIdle(fixture.engine)
    expect(await found({ occurred_to: "2022-12-31T00:00:00Z" })).toEqual([id])
    // Resending the same instant in another time zone changes nothing.
    const before = (await entryOf(id)) as Entry & { updated_at?: string }
    const again = (await patch({ occurred_at: "2022-05-01T00:00:00Z" })) as Entry & { updated_at?: string }
    expect(again.updated_at).toBe(before.updated_at)

    // null clears it: the time filter goes back to the write time.
    expect((await patch({ occurred_at: null })).occurred_at).toBeUndefined()
    await processUntilIdle(fixture.engine)
    expect(await found({ occurred_to: "2022-12-31T00:00:00Z" })).toEqual([])
    expect(await versions(id)).toBe(1)

    await expectError(await send("PATCH", `/v2/entries/${id}`, { occurred_at: "2022-05-01" }), 422, "validation_error")
  })
})
