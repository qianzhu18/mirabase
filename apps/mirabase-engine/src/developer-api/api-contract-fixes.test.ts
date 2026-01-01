import { afterEach, beforeEach, describe, expect, test } from "vitest"

import { processUntilIdle } from "../ingest.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { errorOf, FILE_ENV, fileClient, type FileClient, type Json } from "./file-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"

// Cases where the implementation disagreed with the specification or silently accepted wrong input. No other test
// covers them.

const SPACE = `/v2/spaces/${TREE_SPACE}`

let fixture: ApiKeyFixture
let app: ApiKeyFixture["app"]
let admin: SeededApiKey
let files: FileClient

beforeEach(async () => {
  fixture = await createApiKeyFixture({
    engineEnv: FILE_ENV, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  admin = await fixture.seedKey({ principalId: "principal-alice" })
  app = fixture.appWithEnv(FILE_ENV)
  files = fileClient(app, () => admin.token)
})

afterEach(async () => {
  await fixture.close()
})

function get(path: string, headers: Readonly<Record<string, string>> = {}): Promise<Response> {
  return Promise.resolve(app.request(path, { headers: keyHeaders(admin.token, headers) }))
}

function post(path: string, body: unknown): Promise<Response> {
  return Promise.resolve(app.request(path, { method: "POST", headers: keyHeaders(admin.token), body: JSON.stringify(body) }))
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

type Receipt = { readonly entry_id: string; readonly version_id: string; readonly job_id: string }

/**
 * A well-formed upload creation request: only query parameter handling is under test, and the checksum is the SHA-256
 * of the empty string.
 */
const UPLOAD = {
  path: "/big.bin", size: 32 * 1024 * 1024, media_type: "application/octet-stream",
  checksum_sha256: "47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=",
}

describe("misspelled query parameters are not treated as absent", () => {
  test("files/batch, tree/operations and uploads answer 422 to unknown parameters, and a misspelled branch never writes to the main line", async () => {
    await expectError(
      await post(`${SPACE}/files/batch?brach=exp`, { items: [{ op: "put", path: "/a.md", content: "x" }] }),
      422, "validation_error", "brach",
    )
    await expectError(
      await post(`${SPACE}/tree/operations?brach=exp`, { operations: [{ op: "mkdir", path: "/typo" }] }),
      422, "validation_error", "brach",
    )
    await expectError(
      await post(`${SPACE}/uploads?brach=exp`, UPLOAD),
      422, "validation_error", "brach",
    )
    // Nothing was written to the main line.
    const tree = await json<{ data: readonly Json[] }>(await get(`${SPACE}/tree?recursive=true&limit=100`))
    expect(tree.data.map((node) => node["path"])).not.toContain("/typo")
    expect(tree.data.map((node) => node["path"])).not.toContain("/a.md")
  })

  test("an upload to the main line with mode is 422, by the same rule as PUT files", async () => {
    await expectError(
      await post(`${SPACE}/uploads?mode=755`, UPLOAD),
      422, "validation_error", "mode",
    )
  })
})

describe("default in the query string", () => {
  test("?space_id=default resolves to the same Space as default in the path and does not return an empty page", async () => {
    await json<Receipt>(await post(`${SPACE}/ingest`, { kind: "text", text: "默认 Space 里的一条" }), 202)
    const space = await json<{ id: string }>(await get("/v2/spaces/default"))
    expect(space.id).toBe(TREE_SPACE)
    const entries = await json<{ data: readonly Json[] }>(await get("/v2/entries?space_id=default"))
    expect(entries.data.length).toBe(1)
    expect(entries.data[0]?.["space_id"]).toBe(TREE_SPACE)
    await json(await get("/v2/memories?space_id=default"))
  })

  test("space_ids in the body also accepts default: search and context return the real Space id, deduplicated when mixed with other ids", async () => {
    await json<Receipt>(await post(`${SPACE}/ingest`, { kind: "text", text: "默认 Space 里的蓝鲸备忘" }), 202)
    const searched = await json<{ data: readonly Json[] }>(await post("/v2/retrieval/search", { query: "蓝鲸备忘", space_ids: ["default"] }))
    expect(searched.data[0]?.["space_id"]).toBe(TREE_SPACE)
    const pack = await json<{ scope_used: { space_ids: readonly string[] } }>(
      await post("/v2/retrieval/context", { task: "蓝鲸备忘", space_ids: ["default", TREE_SPACE], tier: "fast" }),
    )
    expect(pack.scope_used.space_ids).toEqual([TREE_SPACE])
    // A nonexistent id is still 404; `default` does not make every spelling valid.
    await expectError(await post("/v2/retrieval/search", { query: "蓝鲸备忘", space_ids: ["col-nope"] }), 404, "not_found")
  })
})

describe("entry source and timestamps", () => {
  test("an entry written as text has source_type, created_at and updated_at", async () => {
    const receipt = await json<Receipt>(await post(`${SPACE}/ingest`, { kind: "text", text: "一条笔记" }), 202)
    const entry = await json(await get(`/v2/entries/${receipt.entry_id}`))
    expect(entry["source_type"]).toBe("note")
    expect(Number.isNaN(Date.parse(String(entry["created_at"])))).toBe(false)
    expect(Number.isNaN(Date.parse(String(entry["updated_at"])))).toBe(false)
  })
})

describe("processing jobs follow the version", () => {
  test("a new write is queued; it is succeeded only after processing, and stage reports the last stage of the chain", async () => {
    const receipt = await json<Receipt>(await post(`${SPACE}/ingest`, { kind: "text", text: "处理链上的一条\n\n正文。" }), 202)
    expect(await json(await get(`/v2/jobs/${receipt.job_id}`))).toMatchObject({ status: "queued", stage: "parse" })
    await processUntilIdle(fixture.engine)
    const processing = await json(await get(`/v2/entries/${receipt.entry_id}/processing`))
    const job = await json(await get(`/v2/jobs/${receipt.job_id}`))
    // The job and `processing` describe the same thing: the job is terminal only once the version is.
    expect(processing["status"]).toBe("published")
    expect(job).toMatchObject({ id: receipt.job_id, status: "succeeded", stage: "publish", entry_id: receipt.entry_id })
  })
})

describe("conversation message times", () => {
  const conversation = (timestamp: unknown): Json => ({
    kind: "conversation", session_id: "s-1", messages: [{ role: "user", content: "我住在柏林。", timestamp }],
  })

  test("accepts an RFC 3339 string and stores the same occurred_at as integer milliseconds", async () => {
    const iso = await json<Receipt>(await post(`${SPACE}/ingest`, conversation("2026-03-01T08:00:00Z")), 202)
    const millis = await json<Receipt>(await post(`${SPACE}/ingest`, conversation(Date.parse("2026-03-01T08:00:00Z"))), 202)
    const first = await json(await get(`/v2/entries/${iso.entry_id}`))
    const second = await json(await get(`/v2/entries/${millis.entry_id}`))
    expect(first["occurred_at"]).toBe("2026-03-01T08:00:00.000Z")
    expect(second["occurred_at"]).toBe(first["occurred_at"])
  })

  test("an integer that looks like seconds is 422 and does not silently land in 1970", async () => {
    const response = await post(`${SPACE}/ingest`, conversation(Math.floor(Date.parse("2026-03-01T08:00:00Z") / 1000)))
    expect(response.status, await response.clone().text()).toBe(422)
    expect((await errorOf(response))["code"]).toBe("validation_error")
  })
})

describe("conditional reads", () => {
  test("view=raw answers 304 to the held ETag and 200 once the content changes; meta has no conditional read", async () => {
    await files.write("/notes/a.md", "第一版")
    const first = await files.get("/notes/a.md")
    const etag = first.headers.get("etag") ?? ""
    expect(etag).not.toBe("")
    const unchanged = await get(`${SPACE}/files?path=%2Fnotes%2Fa.md`, { "if-none-match": etag })
    expect(unchanged.status).toBe(304)
    expect(unchanged.headers.get("etag")).toBe(etag)
    expect(await unchanged.text()).toBe("")
    // `meta` includes processing status and metadata, which change within one version, so the version id cannot be its
    // validator.
    expect((await get(`${SPACE}/files?path=%2Fnotes%2Fa.md&view=meta`, { "if-none-match": etag })).status).toBe(200)
    await files.write("/notes/a.md", "第二版")
    const changed = await get(`${SPACE}/files?path=%2Fnotes%2Fa.md`, { "if-none-match": etag })
    expect(changed.status).toBe(200)
    expect(await changed.text()).toBe("第二版")
  })
})

describe("views that will never exist", () => {
  test("view=text on a binary file is a retryable 404 while processing and 422 view_not_available once processing ends", async () => {
    const bytes = Uint8Array.from({ length: 64 }, (_, index) => (index * 37 + 11) % 256)
    const response = await files.put("/bin/blob.bin", bytes, { "content-type": "application/octet-stream" })
    expect(response.status, await response.clone().text()).toBe(201)
    await expectError(await files.get("/bin/blob.bin", "&view=text"), 404, "content_not_ready", "view")
    await processUntilIdle(fixture.engine)
    await expectError(await files.get("/bin/blob.bin", "&view=text"), 422, "view_not_available", "view")
  })
})

describe("the two vocabularies for source types", () => {
  test("filter.source_types also matches the ingest kind, and a wrong type matches nothing", async () => {
    await json<Receipt>(await post(`${SPACE}/ingest`, { kind: "text", text: "独角鲸在北冰洋过冬。" }), 202)
    const search = async (types: readonly string[]): Promise<readonly Json[]> =>
      (await json<{ data: readonly Json[] }>(await post("/v2/retrieval/search", { query: "独角鲸", filter: { source_types: types } }))).data
    expect((await search(["note"])).length).toBe(1)
    expect((await search(["text"])).length).toBe(1)
    expect((await search(["web"])).length).toBe(0)
  })
})
