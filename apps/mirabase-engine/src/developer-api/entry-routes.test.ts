import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"

import { withEngineTenant } from "../engine.js"
import { URL_STORAGE_RESERVATION_BYTES } from "../cloud-api/usage-counters.js"
import { deleteEntry } from "../entries/entries.js"
import { processUntilIdle } from "../ingest.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { errorOf, FILE_ENV, fileClient, type FileClient, type Json } from "./file-test-support.js"
import { TREE_SPACE, TREE_TENANT } from "./tree-test-support.js"

// The routes that reach an entry by id, plus `ingest`, purge and restore, through real routes, a real key and a real
// database.

const INGEST = `/v2/spaces/${TREE_SPACE}/ingest`
const OTHER_SPACE = "col-entry-foreign"

let fixture: ApiKeyFixture
let app: ApiKeyFixture["app"]
let admin: SeededApiKey
let files: FileClient

function open(env: Readonly<Record<string, string>> = {}): void {
  app = fixture.appWithEnv({ ...FILE_ENV, ...env })
  files = fileClient(app, () => admin.token)
}

beforeEach(async () => {
  fixture = await createApiKeyFixture({
    engineEnv: FILE_ENV, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  admin = await fixture.seedKey({ principalId: "principal-alice" })
  open()
})

afterEach(async () => {
  vi.restoreAllMocks()
  await fixture.close()
})

function get(path: string, token = admin.token): Promise<Response> {
  return Promise.resolve(app.request(path, { headers: keyHeaders(token) }))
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

async function expectError(response: Response, status: number, code: string, field?: string): Promise<Json> {
  const text = await response.clone().text()
  expect(response.status, text).toBe(status)
  const error = await errorOf(response)
  expect(error["code"]).toBe(code)
  if (field !== undefined) expect(error["field"]).toBe(field)
  return error
}

type Receipt = { readonly entry_id: string; readonly version_id: string; readonly job_id: string }

const ingest = async (body: Json, headers: Readonly<Record<string, string>> = {}): Promise<Receipt> =>
  json<Receipt>(await send("POST", INGEST, body, headers), 202)

const ingestText = (text = "第一行标题\n\n正文在这里。"): Promise<Receipt> => ingest({ kind: "text", text })

async function usage(metric: string): Promise<number> {
  const row = (await fixture.admin.query<{ used: number }>("SELECT COALESCE(sum(used), 0)::bigint AS used FROM api_usage_counters WHERE metric = $1", [metric])).rows[0]
  return Number(row?.used ?? 0)
}

async function ledgerText(): Promise<string> {
  const rows = await fixture.admin.query<{ readonly body: string }>("SELECT response_body::text AS body FROM cloud_idempotency_ledger")
  return rows.rows.map((row) => row.body).join("\n")
}

async function versionCount(entryId: string): Promise<number> {
  return (await fixture.admin.query("SELECT 1 FROM versions WHERE entry_id = $1", [entryId])).rows.length
}

/**
 * The gate before parsing fails this version at once without reading a byte: the declared size exceeds the parse limit.
 * The bytes still exist, and the size is restored after processing so `openOriginal` can verify the length.
 */
async function failProcessing(entryId: string): Promise<void> {
  await fixture.admin.query(
    `UPDATE captures SET meta = jsonb_set(meta, '{original_size}', meta -> 'size') || '{"size": 1099511627776}'::jsonb
      WHERE version_id IN (SELECT id FROM versions WHERE entry_id = $1)`, [entryId],
  )
  await processUntilIdle(fixture.engine)
  await fixture.admin.query(
    `UPDATE captures SET meta = jsonb_set(meta, '{size}', meta -> 'original_size') - 'original_size'
      WHERE version_id IN (SELECT id FROM versions WHERE entry_id = $1)`, [entryId],
  )
}

async function treePaths(): Promise<readonly unknown[]> {
  const page = await json<{ data: readonly Json[] }>(await get(`/v2/spaces/${TREE_SPACE}/tree?recursive=true&limit=100`))
  return page.data.filter((node) => node["kind"] === "file").map((node) => node["path"]).sort()
}

/** The receipt of one batch write item without `write.status`, which is read live. */
function withoutStatus(item: Json | undefined): Json | undefined {
  const write = item?.["write"]
  if (item === undefined || write === null || typeof write !== "object") return item
  const { status: _status, ...rest } = write as Json
  return { ...item, write: rest }
}

describe("ingest", () => {
  test("text answers 202, is readable at once, has no path, takes its first line as the title and counts storage in bytes", async () => {
    const text = "第一行标题\n\n正文在这里。"
    const receipt = await ingest({ kind: "text", text })
    expect(receipt).toEqual({
      entry_id: expect.any(String), version_id: expect.any(String), job_id: expect.any(String), knowledge: { state: "searchable" },
      // The current processing status of this version: the fresh buffer already serves it to retrieval.
      status: expect.objectContaining({ state: "searchable", terminal: false }),
    })
    const entry = await json(await get(`/v2/entries/${receipt.entry_id}`))
    expect(entry).toMatchObject({ title: "第一行标题", file: null, latest_version_id: receipt.version_id, knowledge: { state: "searchable" } })
    expect(await json(await get(`/v2/entries/${receipt.entry_id}/content?view=text`))).toMatchObject({ text })
    expect(await (await get(`/v2/entries/${receipt.entry_id}/content`)).text()).toBe(text)
    // Reads by id honor `Range` and `If-None-Match` the same way as reads by path.
    const bytes = Buffer.from(text, "utf8")
    const ranged = await app.request(`/v2/entries/${receipt.entry_id}/content`, { headers: keyHeaders(admin.token, { range: "bytes=0-5" }) })
    expect(ranged.status).toBe(206)
    expect(ranged.headers.get("content-range")).toBe(`bytes 0-5/${String(bytes.byteLength)}`)
    expect(Buffer.from(await ranged.arrayBuffer()).equals(bytes.subarray(0, 6))).toBe(true)
    const beyond = await app.request(`/v2/entries/${receipt.entry_id}/content`, { headers: keyHeaders(admin.token, { range: `bytes=${String(bytes.byteLength + 10)}-` }) })
    expect(beyond.status).toBe(416)
    const unchanged = await app.request(`/v2/entries/${receipt.entry_id}/content`, { headers: keyHeaders(admin.token, { "if-none-match": `"${receipt.version_id}"` }) })
    expect(unchanged.status).toBe(304)
    expect(await usage("storage_bytes")).toBe(Buffer.byteLength(text))
    expect(await usage("writes")).toBe(1)
    const job = await json(await get(`/v2/jobs/${receipt.job_id}`))
    expect(job).toMatchObject({ id: receipt.job_id, status: "queued", stage: "parse", entry_id: receipt.entry_id })
  })

  test("view=text is read in windows with offset and max_chars, counted in code points; Range does not apply to it", async () => {
    // 14 code points: two lines of five characters and a line break each, then an emoji (two UTF-16 units) and one more.
    const text = "一二三四五\n六七八九十\n😀尾"
    const receipt = await ingest({ kind: "text", text })
    const url = `/v2/entries/${receipt.entry_id}/content?view=text`
    // `Range` selects bytes of `view=raw`. The text view is JSON: the header is ignored and the whole text comes back.
    const ranged = await app.request(url, { headers: keyHeaders(admin.token, { range: "bytes=0-5" }) })
    expect(ranged.status).toBe(200)
    expect(ranged.headers.get("content-range")).toBeNull()
    const whole = await json(ranged)
    expect(whole).toMatchObject({ view: "text", text })
    expect(whole).not.toHaveProperty("content_window")
    expect(await json(await get(`${url}&max_chars=7`))).toMatchObject({
      entry_id: receipt.entry_id, version_id: receipt.version_id, view: "text", text: "一二三四五\n",
      content_window: { offset: 0, returned_chars: 6, total_chars: 14, truncated: true, next_offset: 6 },
    })
    const last = await json(await get(`${url}&offset=6`))
    expect(last).toMatchObject({ text: "六七八九十\n😀尾", content_window: { offset: 6, returned_chars: 8, total_chars: 14, truncated: false } })
    expect(last).not.toHaveProperty("content_window.next_offset")
    expect(await json(await get(`${url}&offset=12&max_chars=1`))).toMatchObject({ text: "😀", content_window: { next_offset: 13 } })
    await expectError(await get(`${url}&offset=-1`), 422, "validation_error", "offset")
    await expectError(await get(`${url}&max_chars=100001`), 422, "validation_error", "max_chars")
    // A window is for the text view: the original is read in parts with `Range`.
    await expectError(await get(`/v2/entries/${receipt.entry_id}/content?offset=0`), 422, "validation_error", "offset")
    const unknown = await expectError(await get(`${url}&depth=1`), 422, "validation_error", "depth")
    expect(unknown["message"]).toBe("unknown query parameter \"depth\"; this route accepts: view, version, as_of, offset, max_chars")
  })

  test("a URL answers 202, its text waits for the worker, canonical_url is stored, storage is reserved at a fixed amount and purge returns the same amount", async () => {
    // A text already charged comes first: returning too much or too little would show in its remainder, which a check
    // for zero alone would miss.
    const text = "已经在的文本"
    await ingest({ kind: "text", text })
    const before = Buffer.byteLength(text)
    const receipt = await ingest({ kind: "url", url: "https://example.com/a?b=1" })
    const row = await fixture.admin.query<Json>("SELECT canonical_url, source_type FROM entries WHERE id = $1", [receipt.entry_id])
    expect(row.rows).toEqual([{ canonical_url: "https://example.com/a?b=1", source_type: "web" }])
    // The entry reports the URL it was written with; other sources lack this field.
    expect(await json(await get(`/v2/entries/${receipt.entry_id}`))).toMatchObject({ source_type: "web", url: "https://example.com/a?b=1" })
    const listed = await json<{ data: readonly Json[] }>(await get(`/v2/entries?space_id=${TREE_SPACE}`))
    expect(listed.data.filter((entry) => entry["source_type"] === "note").every((entry) => !("url" in entry))).toBe(true)
    const notReady = await expectError(await get(`/v2/entries/${receipt.entry_id}/content?view=text`), 404, "content_not_ready")
    expect(notReady).toMatchObject({ retryable: true, remediation: { action: "wait_and_retry" } })
    await expectError(await get(`/v2/entries/${receipt.entry_id}/content`), 422, "view_not_available", "view")
    expect(await usage("storage_bytes")).toBe(before + URL_STORAGE_RESERVATION_BYTES)
    await processUntilIdle(fixture.engine)
    expect(await json(await get(`/v2/entries/${receipt.entry_id}/content?view=text`))).toMatchObject({ text: "https://example.com/a?b=1" })
    expect((await send("POST", `/v2/entries/${receipt.entry_id}/purge`)).status).toBe(202)
    expect(await usage("storage_bytes")).toBe(before)
  })

  test("a URL original written before reservations existed was never charged, and purge returns nothing for it", async () => {
    const text = "已经在的文本"
    await ingest({ kind: "text", text })
    const receipt = await ingest({ kind: "url", url: "https://example.com/old" })
    await fixture.admin.query(
      `UPDATE captures SET meta = meta - 'reserved_bytes' WHERE version_id IN (SELECT id FROM versions WHERE entry_id = $1)`,
      [receipt.entry_id],
    )
    expect((await send("POST", `/v2/entries/${receipt.entry_id}/purge`)).status).toBe(202)
    expect(await usage("storage_bytes")).toBe(Buffer.byteLength(text) + URL_STORAGE_RESERVATION_BYTES)
  })

  test("a replay with the key returns the same receipt without a second entry; the same key with different content is 409; the same content without a key makes two entries", async () => {
    const key = { "idempotency-key": "ingest-1" }
    const first = await ingest({ kind: "text", text: "same" }, key)
    expect(await ingest({ kind: "text", text: "same" }, key)).toEqual(first)
    await expectError(await send("POST", INGEST, { kind: "text", text: "other" }, key), 409, "conflict", "Idempotency-Key")
    expect(await usage("writes")).toBe(1)
    expect((await ingest({ kind: "text", text: "same" })).entry_id).not.toBe((await ingest({ kind: "text", text: "same" })).entry_id)
  })

  test("bad requests are rejected before any bytes are stored: blank text, a non-http URL, an empty conversation", async () => {
    await expectError(await send("POST", INGEST, { kind: "text", text: "  \n " }), 422, "validation_error", "text")
    await expectError(await send("POST", INGEST, { kind: "url", url: "ftp://example.com/x" }), 422, "validation_error", "url")
    await expectError(await send("POST", INGEST, { kind: "conversation", session_id: "s", messages: [] }), 422, "validation_error", "messages")
    expect((await fixture.admin.query("SELECT 1 FROM entries WHERE source_type IN ('note', 'web')")).rows).toEqual([])
  })

  test("conversation messages follow chat API conventions: segmented content contributes its text, tool-call turns are skipped and extra fields are not errors", async () => {
    const receipt = await ingest({
      kind: "conversation", session_id: "chat-1", messages: [
        { role: "user", name: "lin", content: [{ type: "text", text: "下周三之前把报价单发给客户。" }, { type: "image_url", image_url: { url: "https://example.com/a.png" } }] },
        { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "lookup", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "call_1", content: "报价单模板在 /sales/quote.xlsx" },
        { role: "assistant", content: "好的，已记下：下周三前发报价单。" },
      ],
    })
    await processUntilIdle(fixture.engine)
    const text = await json<{ text: string }>(await get(`/v2/entries/${receipt.entry_id}/content?view=text`))
    // The three of four messages that have text are present; the image segment and the tool-call-only turn are not;
    // `name` and `tool_calls` stay out of the text.
    expect(text.text).toContain("user: 下周三之前把报价单发给客户。")
    expect(text.text).toContain("tool: 报价单模板在 /sales/quote.xlsx")
    expect(text.text).toContain("assistant: 好的，已记下：下周三前发报价单。")
    expect(text.text).not.toContain("image_url")
    expect(text.text).not.toContain("call_1")
    expect(text.text.match(/assistant:/gu)).toHaveLength(1)

    // No message has text: 422 pointing at messages. A misspelled field is still 422 and is not silently dropped.
    await expectError(await send("POST", INGEST, { kind: "conversation", session_id: "s", messages: [{ role: "assistant", content: null, tool_calls: [] }] }), 422, "validation_error", "messages")
    await expectError(await send("POST", INGEST, { kind: "conversation", session_id: "s", messages: [{ role: "user", contents: "hi" }] }), 422, "validation_error")
  })

  test("every 202 receipt carries the job address: Location for ingest, reprocess and purge is /v2/jobs/{job_id}", async () => {
    const ingested = await send("POST", INGEST, { kind: "text", text: "要走处理链的一段文字" })
    expect(ingested.status).toBe(202)
    const receipt = await ingested.json() as Receipt
    expect(ingested.headers.get("location")).toBe(`/v2/jobs/${receipt.job_id}`)
    await processUntilIdle(fixture.engine)
    const reprocessed = await send("POST", `/v2/entries/${receipt.entry_id}/reprocess`)
    expect(reprocessed.status, await reprocessed.clone().text()).toBe(202)
    expect(reprocessed.headers.get("location")).toBe(`/v2/jobs/${(await reprocessed.json() as { job_id: string }).job_id}`)
    await processUntilIdle(fixture.engine)
    const purged = await send("POST", `/v2/entries/${receipt.entry_id}/purge`)
    expect(purged.status, await purged.clone().text()).toBe(202)
    const purgeJob = (await purged.json() as { job_id: string }).job_id
    expect(purged.headers.get("location")).toBe(`/v2/jobs/${purgeJob}`)
    // The job at that address is readable.
    expect((await get(purged.headers.get("location") ?? "")).status).toBe(200)
  })

  test("validation messages name the field: a missing one says required and the rest are prefixed with the field", async () => {
    const missing = await expectError(await send("POST", INGEST, { kind: "conversation", messages: [{ role: "user", content: "hi" }] }), 422, "validation_error", "session_id")
    expect(missing["message"]).toBe("session_id is required")
    const nested = await expectError(await send("POST", INGEST, { kind: "conversation", session_id: "s", messages: [{ content: "hi" }] }), 422, "validation_error", "messages.0.role")
    expect(nested["message"]).toBe("messages.0.role is required")
    const url = await expectError(await send("POST", INGEST, { kind: "url", url: "not a url" }), 422, "validation_error", "url")
    expect(url["message"]).toMatch(/^url: /u)
    const kind = await expectError(await send("POST", INGEST, { kind: "nope", text: "x" }), 422, "validation_error", "kind")
    // The library's "Invalid discriminator value" is reworded with the accepted values.
    expect(kind["message"]).toMatch(/^kind must be one of "url", "text", "conversation"/u)
  })

  test("idempotent replay comes before quota and backpressure: the original receipt is returned with the quota used up or the queue full", async () => {
    open({ MIRABASE_DEVELOPER_TENANT_WRITES_PER_MONTH: "1", MIRABASE_DEVELOPER_TENANT_QUEUED_JOBS: "1" })
    const key = { "idempotency-key": "ingest-replay" }
    const first = await ingest({ kind: "text", text: "只写一次" }, key)
    expect(await ingest({ kind: "text", text: "只写一次" }, key)).toEqual(first)
    await expectError(await send("POST", INGEST, { kind: "text", text: "two" }), 429, "quota_exceeded")
  })

  test("an exhausted quota is 429 and nothing is written", async () => {
    open({ MIRABASE_DEVELOPER_SPACE_WRITES_PER_MONTH: "1" })
    await ingestText()
    await expectError(await send("POST", INGEST, { kind: "text", text: "two" }), 429, "quota_exceeded")
    expect((await fixture.admin.query("SELECT 1 FROM entries WHERE source_type = 'note'")).rows).toHaveLength(1)
  })
})

describe("reads", () => {
  test("GET /v2/entries pages, filters by Space and rejects other query parameters", async () => {
    const ids = [(await ingestText("a")).entry_id, (await ingestText("b")).entry_id, (await files.write("/c.md", "c")).entry.id]
    const first = await json<{ data: readonly Json[]; next_cursor?: string }>(await get(`/v2/entries?space_id=${TREE_SPACE}&limit=2`))
    expect(first.data).toHaveLength(2)
    expect(first.next_cursor).toEqual(expect.any(String))
    const second = await json<{ data: readonly Json[]; next_cursor?: string }>(await get(`/v2/entries?space_id=${TREE_SPACE}&limit=2&cursor=${first.next_cursor ?? ""}`))
    expect(second.next_cursor).toBeUndefined()
    expect([...first.data, ...second.data].map((entry) => entry["id"]).sort()).toEqual([...ids].sort())
    const file = [...first.data, ...second.data].find((entry) => entry["id"] === ids[2])
    expect(file).toMatchObject({ file: { path: "/c.md" } })
    await expectError(await get("/v2/entries?label=a"), 422, "validation_error", "label")
    expect(await json(await get("/v2/entries?space_id=col-missing"))).toEqual({ data: [] })
  })

  test("GET /v2/entries/{id} has the same shape as view=meta and records a read event with the Space", async () => {
    const write = await files.write("/a.md", "hello")
    const entry = await json(await get(`/v2/entries/${write.entry.id}`))
    expect(entry).toEqual(write.entry)
    expect(await json(await files.get("/a.md", "&view=meta"))).toEqual(entry)
    const events = await fixture.admin.query<Json>(
      "SELECT space_id FROM access_events WHERE action = 'entry.read' AND resource_id = $1 LIMIT 1", [write.entry.id],
    )
    expect(events.rows).toEqual([{ space_id: TREE_SPACE }])
  })

  test("content takes the same read parameters as files: raw, meta, old versions and the same headers", async () => {
    const first = await files.write("/a.md", "one")
    await files.write("/a.md", "two")
    const raw = await get(`/v2/entries/${first.entry.id}/content`)
    expect(await raw.text()).toBe("two")
    expect(raw.headers.get("mirabase-entry-id")).toBe(first.entry.id)
    expect(raw.headers.get("x-content-type-options")).toBe("nosniff")
    const old = await get(`/v2/entries/${first.entry.id}/content?version=${first.version_id}`)
    expect(await old.text()).toBe("one")
    expect(old.headers.get("etag")).toBe(`"${first.version_id}"`)
    expect(await json(await get(`/v2/entries/${first.entry.id}/content?view=meta`))).toMatchObject({ id: first.entry.id })
    await expectError(await get(`/v2/entries/${first.entry.id}/content?view=meta&version=${first.version_id}`), 422, "validation_error", "version")
    await expectError(await get(`/v2/entries/${first.entry.id}/content?version=ver_missing`), 404, "not_found", "version")
    await expectError(await get(`/v2/entries/${first.entry.id}/content?path=/a.md`), 422, "validation_error", "path")
  })

  test("a URL without raw is 422 view_not_available, not 404: the entry exists and the action is to use another view", async () => {
    const { entry_id: entryId } = await ingest({ kind: "url", url: "https://example.com/a" })
    const error = await expectError(await get(`/v2/entries/${entryId}/content?view=raw`), 422, "view_not_available", "view")
    expect(error["remediation"]).toMatchObject({ action: "choose_another_view" })
    await expectError(await get(`/v2/entries/${entryId}/content?view=text`), 404, "content_not_ready", "view")
  })

  test("HEAD content is 405: no original stream is opened and no original fetch is recorded", async () => {
    const write = await files.write("/a.md", "bytes")
    const streamBytes = vi.spyOn(fixture.engine.l0, "streamBytes")
    const response = await app.request(`/v2/entries/${write.entry.id}/content?view=raw`, { method: "HEAD", headers: keyHeaders(admin.token) })
    expect(response.status).toBe(405)
    expect(response.headers.get("allow")).toBe("GET")
    expect(streamBytes).not.toHaveBeenCalled()
    expect((await fixture.admin.query("SELECT 1 FROM access_events WHERE action = 'version.original'")).rows).toEqual([])
    expect(await (await get(`/v2/entries/${write.entry.id}/content?view=raw`)).text()).toBe("bytes")
    expect(streamBytes).toHaveBeenCalledTimes(1)
  })

  test("versions list newest first, page and can be read singly; a version of another entry is 404", async () => {
    const first = await files.write("/a.md", "one")
    const second = await files.write("/a.md", "two")
    const other = await files.write("/b.md", "other")
    const page = await json<{ data: readonly Json[]; next_cursor?: string }>(await get(`/v2/entries/${first.entry.id}/versions?limit=1`))
    // `edit`: the second PUT replaced the 3-byte file with 3 bytes.
    expect(page.data).toEqual([{
      id: second.version_id, entry_id: first.entry.id, status: "accepted", updated_from: first.version_id, created_at: expect.any(String),
      edit: { kind: "rewrite", size_bytes: 3, previous_size_bytes: 3 },
    }])
    const rest = await json<{ data: readonly Json[]; next_cursor?: string }>(await get(`/v2/entries/${first.entry.id}/versions?limit=1&cursor=${page.next_cursor ?? ""}`))
    expect(rest.data.map((version) => version["id"])).toEqual([first.version_id])
    expect(rest.next_cursor).toBeUndefined()
    expect(await json(await get(`/v2/entries/${first.entry.id}/versions/${first.version_id}`))).toMatchObject({ id: first.version_id })
    await expectError(await get(`/v2/entries/${first.entry.id}/versions/${other.version_id}`), 404, "not_found", "version_id")
  })

  test("processing and knowledge state agree, and the job reaches succeeded", async () => {
    const receipt = await ingestText()
    expect(await json(await get(`/v2/entries/${receipt.entry_id}/processing`))).toEqual({
      entry_id: receipt.entry_id, version_id: receipt.version_id, status: "accepted", knowledge_state: "searchable",
      // Progress fields: not started, first in this account's queue and waiting for a free worker.
      stage: "queued", progress: { done: 0, total: 3 },
      queue: { position: 0, waited_seconds: expect.any(Number), waiting_for: "capacity" },
      // The status pinned to this version is named `write_status`, because `status` here is the version status.
      write_status: expect.objectContaining({ version_id: receipt.version_id, state: "searchable", terminal: false }),
    })
    await processUntilIdle(fixture.engine)
    expect(await json(await get(`/v2/entries/${receipt.entry_id}/processing`))).toMatchObject({ status: "published", knowledge_state: "indexed" })
    expect(await json(await get(`/v2/entries/${receipt.entry_id}`))).toMatchObject({ knowledge: { state: "indexed", indexed_version_id: receipt.version_id } })
    expect(await json(await get(`/v2/jobs/${receipt.job_id}`))).toMatchObject({ kind: "processing", status: "succeeded", created_at: expect.stringMatching(/\.\d{6}Z$/) })
  })

  test("processing failure: processing and the job both report the error code, knowledge.state is failed and the bytes are still readable", async () => {
    const write = await files.write("/a.md", "too large to parse")
    const read = vi.spyOn(fixture.engine.l0, "getBytes")
    await failProcessing(write.entry.id)
    expect(read).not.toHaveBeenCalled()
    const processing = await json<{ error?: Json; status: string }>(await get(`/v2/entries/${write.entry.id}/processing`))
    expect(processing.status).toBe("failed")
    expect(processing.error).toEqual({ code: "document_too_large", message: expect.stringContaining("parse limit") })
    // A failed entry carries its reason when read (`developer-entry-failure.ts`), the same as the processing error; the
    // list does too.
    expect(await json(await get(`/v2/entries/${write.entry.id}`))).toMatchObject({ knowledge: { state: "failed", error: processing.error } })
    const listed = await json<{ data: Json[] }>(await get(`/v2/entries`))
    expect(listed.data.find((entry) => entry["id"] === write.entry.id)).toMatchObject({ knowledge: { state: "failed", error: processing.error } })
    expect(listed.data.filter((entry) => (entry["knowledge"] as Json)["state"] !== "failed").every((entry) => !("error" in (entry["knowledge"] as Json)))).toBe(true)
    const job = (await fixture.admin.query<{ id: string }>("SELECT id FROM jobs WHERE entry_id = $1 AND stage = 'parse'", [write.entry.id])).rows[0]
    expect(await json(await get(`/v2/jobs/${job?.id ?? ""}`))).toMatchObject({ status: "failed", error: { code: "document_too_large" } })
    expect(await (await get(`/v2/entries/${write.entry.id}/content`)).text()).toBe("too large to parse")
  })

  test("the list filters by q (title or path, literal, case-insensitive) and state, and the filtered state matches what a read returns; in trash q matches the original path", async () => {
    type Listed = { id: string; knowledge: { state: string } }
    const ids = async (query: string): Promise<readonly string[]> => {
      const page = await json<{ data: readonly Listed[] }>(await get(`/v2/entries?space_id=${TREE_SPACE}&limit=100&${query}`))
      const state = new URLSearchParams(query).get("state")
      if (state !== null) expect(page.data.every((entry) => entry.knowledge.state === state)).toBe(true)
      return page.data.map((entry) => entry.id).sort()
    }
    const alpha = (await files.write("/docs/Alpha-Report.md", "alpha")).entry.id
    const beta = (await files.write("/notes/beta.md", "beta")).entry.id
    const odd = (await files.write("/odd/100%_done.md", "odd")).entry.id
    const gamma = (await ingestText("Gamma 标题\n\n正文")).entry_id
    const url = await ingest({ kind: "url", url: "https://example.com/state" })

    // Text in the fresh buffer is searchable; a URL not fetched yet is readable.
    expect(await ids("state=searchable")).toEqual([alpha, beta, odd, gamma].sort())
    expect(await ids("state=readable")).toEqual([url.entry_id])
    expect(await ids("state=indexed")).toEqual([])

    expect(await ids("q=ALPHA")).toEqual([alpha])
    expect(await ids("q=notes%2F")).toEqual([beta])
    expect(await ids(`q=${encodeURIComponent("%_")}`)).toEqual([odd])
    expect(await ids(`q=${encodeURIComponent("gamma 标")}`)).toEqual([gamma])
    expect(await ids("q=nothing-matches")).toEqual([])

    await fixture.admin.query("UPDATE versions SET status = 'failed' WHERE id = $1", [url.version_id])
    await fixture.admin.query("UPDATE versions SET status = 'published' WHERE entry_id = $1", [alpha])
    expect(await ids("state=failed")).toEqual([url.entry_id])
    expect(await ids("state=readable")).toEqual([])
    expect(await ids("state=indexed")).toEqual([alpha])
    expect(await ids("q=alpha&state=indexed")).toEqual([alpha])
    expect(await ids("q=beta&state=indexed")).toEqual([])

    await files.remove("/notes/beta.md")
    expect(await ids("trashed=true&q=notes")).toEqual([beta])
    expect(await ids("q=notes")).toEqual([])

    await expectError(await get("/v2/entries?q="), 422, "validation_error", "q")
    await expectError(await get("/v2/entries?q=%20%20"), 422, "validation_error", "q")
    await expectError(await get(`/v2/entries?q=${"x".repeat(201)}`), 422, "validation_error", "q")
    await expectError(await get("/v2/entries?state=done"), 422, "validation_error", "state")
  })

  test("a URL fetch failure: processing and the job both report url_fetch_failed with an English message, and the internal sentence is not exposed", async () => {
    const receipt = await ingest({ kind: "url", url: "https://example.com/a" })
    // A terminal failure is stored in versions.error; this is the text the parser stores (`adapters/url-failure.ts`).
    await fixture.admin.query("UPDATE versions SET status = 'failed', error = $2 WHERE id = $1", [
      receipt.version_id, "url parsing failed for example.com: 引擎自抓失败: snapshot fetch failed for example.com",
    ])
    const error = {
      code: "url_fetch_failed",
      message: "Could not fetch example.com. The page may be offline, block automated requests, or not be publicly reachable.",
    }
    expect(await json(await get(`/v2/entries/${receipt.entry_id}/processing`))).toMatchObject({ status: "failed", error })
    expect(await json(await get(`/v2/jobs/${receipt.job_id}`))).toMatchObject({ status: "failed", error })
  })

  test("after delete every read by id is 404 and the job is still readable", async () => {
    const write = await files.write("/a.md", "x")
    const job = (await fixture.admin.query<{ id: string }>("SELECT id FROM jobs WHERE entry_id = $1 LIMIT 1", [write.entry.id])).rows[0]
    await files.remove("/a.md")
    await expectError(await get(`/v2/entries/${write.entry.id}`), 404, "not_found", "entry_id")
    await expectError(await get(`/v2/entries/${write.entry.id}/processing`), 404, "not_found", "entry_id")
    await expectError(await get(`/v2/entries/${write.entry.id}/versions`), 404, "not_found", "entry_id")
    expect((await get(`/v2/jobs/${job?.id ?? ""}`)).status).toBe(200)
  })

  test("trash list: deleted entries are listed with original path and deletion time, return to the normal list on restore and are in neither after purge", async () => {
    type Listed = { id: string; file: Json | null; trash?: { deleted_at: string; path?: string; delete_batch_id?: string } }
    const list = async (query: string) => (await json<{ data: readonly Listed[]; next_cursor?: string }>(await get(`/v2/entries?${query}`))).data
    const kept = await files.write("/keep.md", "stays")
    const file = await files.write("/docs/gone.md", "going to the trash")
    const text = await ingestText("没有路径的一条")
    await files.remove("/docs/gone.md")
    expect((await send("DELETE", `/v2/entries/${text.entry_id}`)).status).toBeLessThan(300)

    // The normal list has no deleted entries and no `trash` field.
    const live = await list(`space_id=${TREE_SPACE}`)
    expect(live.map((entry) => entry.id)).toEqual([kept.entry.id])
    expect(live[0]).not.toHaveProperty("trash")
    expect((await list(`space_id=${TREE_SPACE}&trashed=false`)).map((entry) => entry.id)).toEqual([kept.entry.id])

    const trashed = await list(`space_id=${TREE_SPACE}&trashed=true`)
    expect(trashed.map((entry) => entry.id).sort()).toEqual([file.entry.id, text.entry_id].sort())
    const trashedFile = trashed.find((entry) => entry.id === file.entry.id)
    expect(trashedFile?.file).toBeNull()
    expect(trashedFile?.trash).toEqual({
      deleted_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/u), path: "/docs/gone.md", delete_batch_id: expect.any(String),
      // Who deleted it and its size, as shown in the console trash.
      deleted_by: "principal-alice", size: Buffer.byteLength("going to the trash"),
    })
    // An entry without a path has no tombstone: only time and size, with no path, batch or deleter.
    expect(trashed.find((entry) => entry.id === text.entry_id)?.trash).toEqual({
      deleted_at: expect.stringMatching(/^\d{4}-/u), size: Buffer.byteLength("没有路径的一条"),
    })

    // Paging uses the same cursors as the normal list.
    const first = await json<{ data: readonly Listed[]; next_cursor?: string }>(await get(`/v2/entries?space_id=${TREE_SPACE}&trashed=true&limit=1`))
    expect(first.data).toHaveLength(1)
    const rest = await list(`space_id=${TREE_SPACE}&trashed=true&limit=1&cursor=${first.next_cursor ?? ""}`)
    expect([first.data[0]?.id, rest[0]?.id].sort()).toEqual([file.entry.id, text.entry_id].sort())

    // Restore: back in the normal list, with its path.
    expect((await send("POST", `/v2/entries/${file.entry.id}/restore`)).status).toBe(200)
    expect((await list(`space_id=${TREE_SPACE}&trashed=true`)).map((entry) => entry.id)).toEqual([text.entry_id])
    expect((await list(`space_id=${TREE_SPACE}`)).map((entry) => entry.id).sort()).toEqual([kept.entry.id, file.entry.id].sort())

    // Purge: unreadable from both lists from the moment of the request.
    expect((await send("POST", `/v2/entries/${text.entry_id}/purge`)).status).toBe(202)
    expect(await list(`space_id=${TREE_SPACE}&trashed=true`)).toEqual([])

    await expectError(await get(`/v2/entries?trashed=yes`), 422, "validation_error", "trashed")
  })

  test("bulk purge of trash: everything or one delete batch; purged entries appear in neither list and quota is returned; a non-owner cannot purge", async () => {
    const purge = (body?: Json, token = admin.token): Promise<Response> => send("POST", `/v2/spaces/${TREE_SPACE}/trash/purge`, body, {}, token)
    const trash = async (): Promise<readonly { id: string; trash?: { delete_batch_id?: string } }[]> =>
      (await json<{ data: readonly { id: string; trash?: { delete_batch_id?: string } }[] }>(await get(`/v2/entries?space_id=${TREE_SPACE}&trashed=true`))).data
    const kept = await files.write("/keep.md", "stays")
    await files.write("/batch/a.md", "a")
    await files.write("/batch/b.md", "b")
    await files.write("/single.md", "c")
    await files.remove("/single.md")
    // Deleting a directory recursively puts both files in one delete batch.
    const removed = await send("POST", `/v2/spaces/${TREE_SPACE}/tree/operations`, { operations: [{ op: "delete", path: "/batch", recursive: true }] })
    const { delete_batch_id: batch } = await json<{ delete_batch_id: string }>(removed)
    expect((await trash())).toHaveLength(3)

    // Only this batch is purged: the other entry stays in trash.
    const first = await json<{ purged: readonly { entry_id: string; job_id: string }[]; has_more: boolean }>(await purge({ delete_batch_id: batch }))
    expect(first.purged).toHaveLength(2)
    expect(first.has_more).toBe(false)
    expect(first.purged.every((item) => item.job_id.length > 0)).toBe(true)
    const left = await trash()
    expect(left).toHaveLength(1)
    expect(left[0]?.trash?.delete_batch_id).not.toBe(batch)

    // Without a body the rest is purged. Calling again finds nothing and is not an error.
    expect((await json<{ purged: readonly unknown[] }>(await purge())).purged).toHaveLength(1)
    expect(await trash()).toEqual([])
    expect(await json(await purge())).toEqual({ purged: [], has_more: false })
    // Undeleted entries are unaffected, and purged bytes return to the quota.
    expect((await json<{ data: readonly { id: string }[] }>(await get(`/v2/entries?space_id=${TREE_SPACE}`))).data.map((entry) => entry.id)).toEqual([kept.entry.id])
    expect(await usage("storage_bytes")).toBe(Buffer.byteLength("stays"))

    // Requires knowledge:manage; a member who is not the owner cannot purge; without visibility of the Space it is 404.
    await files.write("/again.md", "x")
    await files.remove("/again.md")
    const writer = await fixture.seedKey({ principalId: "principal-alice", capabilities: ["knowledge:read", "knowledge:write"] })
    await expectError(await purge(undefined, writer.token), 403, "forbidden")
    await fixture.admin.query("INSERT INTO space_acl (tenant, space_id, principal_id, role) VALUES ($1, $2, 'principal-carol', 'editor')", [TREE_TENANT, TREE_SPACE])
    const editor = await fixture.seedKey({ principalId: "principal-carol" })
    expect((await purge(undefined, editor.token)).status).toBe(403)
    expect(await trash()).toHaveLength(1)
    await expectError(await send("POST", `/v2/spaces/${OTHER_SPACE}/trash/purge`), 404, "not_found")
  })

  test("the trash list is only for those who can see the Space: another user's key lists nothing", async () => {
    const file = await files.write("/private.md", "mine")
    await files.remove("/private.md")
    const stranger = await fixture.seedKey({ principalId: "principal-carol" })
    const seen = await json<{ data: readonly { id: string }[] }>(await get("/v2/entries?trashed=true", stranger.token))
    expect(seen.data.map((entry) => entry.id)).not.toContain(file.entry.id)
    // The owner can list it, which shows the check above did not pass on an empty list.
    const own = await json<{ data: readonly { id: string }[] }>(await get("/v2/entries?trashed=true"))
    expect(own.data.map((entry) => entry.id)).toContain(file.entry.id)
  })
})

describe("titles and version notes", () => {
  test("a title change is a new version sharing the bytes, goes through processing and emits update; the same title does nothing", async () => {
    const receipt = await ingestText("old body")
    const entry = await json<{ latest_version_id: string; title: string }>(await send("PATCH", `/v2/entries/${receipt.entry_id}`, { title: "新标题" }))
    expect(entry.title).toBe("新标题")
    expect(entry.latest_version_id).not.toBe(receipt.version_id)
    expect(await (await get(`/v2/entries/${receipt.entry_id}/content`)).text()).toBe("old body")
    expect(await json(await get(`/v2/entries/${receipt.entry_id}/versions/${entry.latest_version_id}`))).toMatchObject({ updated_from: receipt.version_id })
    const origins = await fixture.admin.query<{ origins: number }>(
      "SELECT count(DISTINCT COALESCE(c.l0_path, c.object_ref))::int AS origins FROM captures c JOIN versions v ON v.id = c.version_id WHERE v.entry_id = $1", [receipt.entry_id],
    )
    expect(origins.rows).toEqual([{ origins: 1 }])
    expect(await usage("writes")).toBe(2)
    expect(await usage("storage_bytes")).toBe(8)
    const count = await versionCount(receipt.entry_id)
    await json(await send("PATCH", `/v2/entries/${receipt.entry_id}`, { title: "新标题" }))
    expect(await versionCount(receipt.entry_id)).toBe(count)
    await processUntilIdle(fixture.engine)
    const documents = await fixture.admin.query<Json>("SELECT title FROM documents WHERE version_id = $1", [entry.latest_version_id])
    expect(documents.rows).toEqual([{ title: "新标题" }])
  })

  test("a file's title is its name in the path: 422, as are an empty request and extra fields", async () => {
    const write = await files.write("/a.md", "x")
    await expectError(await send("PATCH", `/v2/entries/${write.entry.id}`, { title: "b.md" }), 422, "validation_error", "title")
    const receipt = await ingestText()
    await expectError(await send("PATCH", `/v2/entries/${receipt.entry_id}`, {}), 422, "validation_error")
    await expectError(await send("PATCH", `/v2/entries/${receipt.entry_id}`, { labels: ["a=b"] }), 422, "validation_error")
  })

  test("a version note can be written and read back, is 422 over 120 characters and can be changed only by the Space owner", async () => {
    const write = await files.write("/a.md", "x")
    const url = `/v2/entries/${write.entry.id}/versions/${write.version_id}/message`
    expect(await json(await send("PATCH", url, { message: "发布前的版本" }))).toMatchObject({ id: write.version_id, message: "发布前的版本" })
    await expectError(await send("PATCH", url, { message: "字".repeat(121) }), 422, "validation_error", "message")
    await fixture.admin.query("INSERT INTO space_acl (tenant, space_id, principal_id, role) VALUES ($1, $2, 'principal-carol', 'editor')", [TREE_TENANT, TREE_SPACE])
    const editor = await fixture.seedKey({ principalId: "principal-carol" })
    await expectError(await send("PATCH", url, { message: "x" }, {}, editor.token), 403, "forbidden")
  })
})

describe("revert", () => {
  test("revert writes old content as a new version whose predecessor is latest, sharing bytes without counting storage again", async () => {
    const first = await files.write("/a.md", "one")
    const second = await files.write("/a.md", "two!")
    const entry = await json<{ latest_version_id: string }>(await send("POST", `/v2/entries/${first.entry.id}/revert`, { version_id: first.version_id }))
    expect(entry.latest_version_id).not.toBe(second.version_id)
    expect(await (await files.get("/a.md")).text()).toBe("one")
    expect(await json(await get(`/v2/entries/${first.entry.id}/versions/${entry.latest_version_id}`))).toMatchObject({ updated_from: second.version_id })
    expect(await usage("storage_bytes")).toBe(7)
    expect(await usage("writes")).toBe(3)
    expect((await fixture.admin.query<Json>("SELECT op, path FROM space_change_events ORDER BY seq DESC LIMIT 1")).rows).toEqual([{ op: "update", path: "/a.md" }])
  })

  test("reverting to latest does nothing; replays with a key work; a missing version is 404", async () => {
    const write = await files.write("/a.md", "one")
    await json(await send("POST", `/v2/entries/${write.entry.id}/revert`, { version_id: write.version_id }))
    expect(await versionCount(write.entry.id)).toBe(1)
    const second = await files.write("/a.md", "two")
    const key = { "idempotency-key": "revert-1" }
    const reverted = await json(await send("POST", `/v2/entries/${write.entry.id}/revert`, { version_id: write.version_id }, key))
    expect(await json(await send("POST", `/v2/entries/${write.entry.id}/revert`, { version_id: write.version_id }, key))).toEqual(reverted)
    expect(await versionCount(write.entry.id)).toBe(3)
    await expectError(await send("POST", `/v2/entries/${write.entry.id}/revert`, { version_id: "ver_missing" }), 404, "not_found", "version_id")
    expect(second.previous_version_id).toBe(write.version_id)
  })

  test("If-Match on revert: a wrong base is 412 with the current version and no new version; it reverts only on a match; a malformed value is 422", async () => {
    const first = await files.write("/a.md", "one")
    const second = await files.write("/a.md", "two")
    const url = `/v2/entries/${first.entry.id}/revert`
    const body = { version_id: first.version_id }
    const stale = await expectError(await send("POST", url, body, { "if-match": `"${first.version_id}"` }), 412, "precondition_failed", "If-Match")
    expect(stale["current_version_id"]).toBe(second.version_id)
    expect(await versionCount(first.entry.id)).toBe(2)
    await expectError(await send("POST", url, body, { "if-match": `"a", "b"` }), 422, "validation_error", "If-Match")
    // A weak validator (`W/`), as sent after a proxy compresses the response, is accepted too.
    expect((await send("POST", url, body, { "if-match": `W/"${second.version_id}"` })).status).toBe(200)
    expect(await versionCount(first.entry.id)).toBe(3)
    expect((await send("POST", url, { version_id: second.version_id }, { "if-match": "*" })).status).toBe(200)
  })

  test("after latest moves back, the discarded version stays in the chain, its bytes are readable and revert can bring it back", async () => {
    const first = await files.write("/a.md", "good")
    const second = await files.write("/a.md", "lost bytes")
    await fixture.admin.query("UPDATE versions SET status = 'discarded' WHERE id = $1", [second.version_id])
    await fixture.admin.query("UPDATE entries SET latest_version_id = $1 WHERE id = $2", [first.version_id, first.entry.id])
    expect(await (await files.get("/a.md")).text()).toBe("good")
    const versions = await json<{ data: readonly Json[] }>(await get(`/v2/entries/${first.entry.id}/versions`))
    expect(versions.data.map((version) => version["status"])).toContain("discarded")
    expect(await (await get(`/v2/entries/${first.entry.id}/content?version=${second.version_id}`)).text()).toBe("lost bytes")
    expect((await send("POST", `/v2/entries/${first.entry.id}/revert`, { version_id: second.version_id })).status).toBe(200)
    expect(await (await files.get("/a.md")).text()).toBe("lost bytes")
  })

  test("If-Match also applies to an entry without a path, which cannot use files", async () => {
    const { entry_id: entryId, version_id: first } = await ingestText()
    const titled = await json<{ latest_version_id: string }>(await send("PATCH", `/v2/entries/${entryId}`, { title: "新标题" }))
    await expectError(await send("POST", `/v2/entries/${entryId}/revert`, { version_id: first }, { "if-match": `"${first}"` }), 412, "precondition_failed")
    expect((await send("POST", `/v2/entries/${entryId}/revert`, { version_id: first }, { "if-match": `"${titled.latest_version_id}"` })).status).toBe(200)
  })

  test("the same idempotency key with a different If-Match is another request: 409, not a replay", async () => {
    const first = await files.write("/a.md", "one")
    const second = await files.write("/a.md", "two")
    const key = "revert-precondition"
    const url = `/v2/entries/${first.entry.id}/revert`
    expect((await send("POST", url, { version_id: first.version_id }, { "idempotency-key": key })).status).toBe(200)
    await expectError(await send("POST", url, { version_id: first.version_id }, { "idempotency-key": key, "if-match": `"${second.version_id}"` }), 409, "conflict")
  })

  test("an editor can revert and a viewer cannot; an agent reverting someone else's file needs direct", async () => {
    const first = await files.write("/a.md", "one")
    await files.write("/a.md", "two")
    await fixture.admin.query("INSERT INTO space_acl (tenant, space_id, principal_id, role) VALUES ($1, $2, 'principal-carol', 'editor')", [TREE_TENANT, TREE_SPACE])
    const editor = await fixture.seedKey({ principalId: "principal-carol" })
    const url = `/v2/entries/${first.entry.id}/revert`
    expect((await send("POST", url, { version_id: first.version_id }, {}, editor.token)).status).toBe(200)
    await fixture.admin.query("UPDATE principals SET roles = ARRAY['agent'] WHERE id = 'principal-carol'")
    await expectError(await send("POST", url, { version_id: first.version_id }, {}, editor.token), 403, "proposal_required")
    await fixture.admin.query("UPDATE space_acl SET role = 'viewer' WHERE principal_id = 'principal-carol' AND space_id = $1", [TREE_SPACE])
    await expectError(await send("POST", url, { version_id: first.version_id }, {}, editor.token), 403, "forbidden")
  })
})

describe("reprocess", () => {
  test("while processing it is 409 job_in_flight with the job id; afterwards the request creates a job for the target version", async () => {
    const receipt = await ingestText()
    const busy = await expectError(await send("POST", `/v2/entries/${receipt.entry_id}/reprocess`), 409, "job_in_flight")
    expect(busy).toMatchObject({ job_id: receipt.job_id, remediation: { action: "wait_and_retry" } })
    await processUntilIdle(fixture.engine)
    const { job_id: jobId } = await json<{ job_id: string }>(await send("POST", `/v2/entries/${receipt.entry_id}/reprocess`), 202)
    expect(jobId).toEqual(expect.any(String))
    expect((await get(`/v2/jobs/${jobId}`)).status).toBe(200)
  })

  test("when latest has failed, the failed stage is retried without a new version; a replay with the key returns the same receipt", async () => {
    const write = await files.write("/a.md", "retry me")
    await failProcessing(write.entry.id)
    const count = await versionCount(write.entry.id)
    const key = { "idempotency-key": "reprocess-1" }
    const receipt = await json(await send("POST", `/v2/entries/${write.entry.id}/reprocess`, undefined, key), 202)
    expect(await json(await send("POST", `/v2/entries/${write.entry.id}/reprocess`, undefined, key), 202)).toEqual(receipt)
    expect(await versionCount(write.entry.id)).toBe(count)
    expect(await json(await get(`/v2/entries/${write.entry.id}/processing`))).toMatchObject({ status: "accepted" })
  })
})

describe("DELETE /v2/entries/{id}", () => {
  async function addMember(role: string): Promise<SeededApiKey> {
    await fixture.admin.query("INSERT INTO space_acl (tenant, space_id, principal_id, role) VALUES ($1, $2, 'principal-carol', $3)", [TREE_TENANT, TREE_SPACE, role])
    return fixture.seedKey({ principalId: "principal-carol" })
  }

  test("an entry without a path goes to trash: unreadable, 404 the second time, brought back by restore, with audit and events", async () => {
    const { entry_id: entryId } = await ingestText()
    await processUntilIdle(fixture.engine)
    expect(await json(await send("DELETE", `/v2/entries/${entryId}`))).toEqual({ entry_id: entryId, deleted: true })
    await expectError(await get(`/v2/entries/${entryId}`), 404, "not_found")
    await expectError(await send("DELETE", `/v2/entries/${entryId}`), 404, "not_found")
    expect(await usage("writes")).toBe(2)
    expect((await fixture.admin.query<Json>("SELECT action, resource_id FROM access_events WHERE action = 'entry.trash'")).rows)
      .toEqual([{ action: "entry.trash", resource_id: entryId }])
    expect((await fixture.admin.query<Json>("SELECT op FROM space_change_events WHERE entry_id = $1 ORDER BY seq DESC LIMIT 1", [entryId])).rows)
      .toEqual([{ op: "delete" }])
    expect(await json(await send("POST", `/v2/entries/${entryId}/restore`))).toMatchObject({ id: entryId, file: null })
  })

  test("an editor can take back what it ingested; otherwise only the owner-only purge would remain", async () => {
    const editor = await addMember("editor")
    const { entry_id: entryId } = await json<Receipt>(await send("POST", INGEST, { kind: "text", text: "写错了" }, {}, editor.token), 202)
    await expectError(await send("POST", `/v2/entries/${entryId}/purge`, undefined, {}, editor.token), 403, "forbidden")
    expect(await json(await send("DELETE", `/v2/entries/${entryId}`, undefined, {}, editor.token))).toEqual({ entry_id: entryId, deleted: true })
  })

  test("deleting a file by id removes its path too and leaves a tombstone; restore brings the path back", async () => {
    const write = await files.write("/d/a.md", "body")
    await json(await send("DELETE", `/v2/entries/${write.entry.id}`))
    expect((await files.get("/d/a.md")).status).toBe(404)
    expect((await fixture.admin.query<Json>("SELECT entry_id FROM path_tombstones WHERE entry_id = $1", [write.entry.id])).rows).toHaveLength(1)
    expect((await fixture.admin.query<Json>("SELECT op, path FROM space_change_events WHERE entry_id = $1 ORDER BY seq DESC LIMIT 1", [write.entry.id])).rows)
      .toEqual([{ op: "delete", path: "/d/a.md" }])
    expect(await json(await send("POST", `/v2/entries/${write.entry.id}/restore`))).toMatchObject({ file: { path: "/d/a.md" } })
    expect(await (await files.get("/d/a.md")).text()).toBe("body")
  })

  test("deleting a renamed file removes its current path, not the old name on the entry", async () => {
    const write = await files.write("/old.md", "body")
    const moved = await send("POST", `/v2/spaces/${TREE_SPACE}/tree/operations`, { operations: [{ op: "move", from: "/old.md", to: "/new.md" }] })
    expect(moved.status).toBe(200)
    await files.write("/old.md", "别的文件")
    await json(await send("DELETE", `/v2/entries/${write.entry.id}`))
    expect((await files.get("/new.md")).status).toBe(404)
    expect(await (await files.get("/old.md")).text()).toBe("别的文件")
  })

  test("If-Match on delete: a wrong base is 412 and nothing is deleted; it deletes only on a match", async () => {
    const first = await files.write("/a.md", "one")
    const second = await files.write("/a.md", "two")
    const stale = await expectError(await send("DELETE", `/v2/entries/${first.entry.id}`, undefined, { "if-match": `"${first.version_id}"` }), 412, "precondition_failed")
    expect(stale["current_version_id"]).toBe(second.version_id)
    expect((await files.get("/a.md")).status).toBe(200)
    expect((await send("DELETE", `/v2/entries/${first.entry.id}`, undefined, { "if-match": `"${second.version_id}"` })).status).toBe(200)
  })

  test("a viewer cannot delete; an agent needs direct to delete others' files and deletes its own directly", async () => {
    const write = await files.write("/a.md", "one")
    const carol = await addMember("viewer")
    await expectError(await send("DELETE", `/v2/entries/${write.entry.id}`, undefined, {}, carol.token), 403, "forbidden")
    await fixture.admin.query("UPDATE space_acl SET role = 'editor' WHERE principal_id = 'principal-carol' AND space_id = $1", [TREE_SPACE])
    await fixture.admin.query("UPDATE principals SET roles = ARRAY['agent'] WHERE id = 'principal-carol'")
    await expectError(await send("DELETE", `/v2/entries/${write.entry.id}`, undefined, {}, carol.token), 403, "proposal_required")
    expect((await files.get("/a.md")).status).toBe(200)
    const mine = await json<Receipt>(await send("POST", INGEST, { kind: "text", text: "Agent 自己的" }, {}, carol.token), 202)
    expect((await send("DELETE", `/v2/entries/${mine.entry_id}`, undefined, {}, carol.token)).status).toBe(200)
  })

  test("agent private memory: an editor of the same Space can neither see nor delete it, and only the owner can act on it", async () => {
    const { entry_id: entryId } = await ingestText()
    await fixture.admin.query("UPDATE entries SET memory_scope = 'agent:principal-dave', memory_kind = 'preference' WHERE id = $1", [entryId])
    const editor = await addMember("editor")
    await expectError(await send("DELETE", `/v2/entries/${entryId}`, undefined, {}, editor.token), 404, "not_found")
    await expectError(await send("POST", `/v2/entries/${entryId}/revert`, { version_id: "ver_missing" }, {}, editor.token), 404, "not_found")
    expect((await send("DELETE", `/v2/entries/${entryId}`)).status).toBe(200)
  })
})

describe("purge and restore", () => {
  test("purging a live file: it disappears from the tree and from reads at once, storage is returned, one audit row is written and the path text is gone when the job finishes", async () => {
    const write = await files.write("/a/b.md", "12345")
    await processUntilIdle(fixture.engine)
    const { job_id: jobId } = await json<{ job_id: string }>(await send("POST", `/v2/entries/${write.entry.id}/purge`), 202)
    expect(await treePaths()).toEqual([])
    await expectError(await get(`/v2/entries/${write.entry.id}`), 404, "not_found")
    expect(await usage("storage_bytes")).toBe(0)
    const audit = await fixture.admin.query<Json>("SELECT space_id, outcome FROM access_events WHERE action = 'entry.purge' AND resource_id = $1", [write.entry.id])
    expect(audit.rows).toEqual([{ space_id: TREE_SPACE, outcome: "allowed" }])
    await processUntilIdle(fixture.engine)
    expect(await json(await get(`/v2/jobs/${jobId}`))).toMatchObject({ status: "succeeded", stage: "purge" })
    expect((await fixture.admin.query("SELECT 1 FROM path_nodes WHERE entry_id = $1", [write.entry.id])).rows).toEqual([])
    const events = await fixture.admin.query<{ path: string | null }>("SELECT path FROM space_change_events WHERE entry_id = $1", [write.entry.id])
    expect(events.rows.every((row) => row.path === null)).toBe(true)
  })

  test("purging from trash: bytes of every version are returned and a shared original counts once; a repeated request returns the same job and returns storage once", async () => {
    const first = await files.write("/a.md", "one")
    await files.write("/a.md", "two22")
    await json(await send("POST", `/v2/entries/${first.entry.id}/revert`, { version_id: first.version_id }))
    await files.write("/keep.md", "kept")
    expect(await usage("storage_bytes")).toBe(12)
    await files.remove("/a.md")
    expect(await usage("storage_bytes")).toBe(12)
    const url = `/v2/entries/${first.entry.id}/purge`
    const receipt = await json(await send("POST", url), 202)
    expect(await usage("storage_bytes")).toBe(4)
    expect(await json(await send("POST", url), 202)).toEqual(receipt)
    expect(await usage("storage_bytes")).toBe(4)
    expect((await fixture.admin.query("SELECT 1 FROM access_events WHERE action = 'entry.purge'")).rows).toHaveLength(1)
  })

  test("purge ignores the write quota: with the quota used up it is the only way out", async () => {
    open({ MIRABASE_DEVELOPER_SPACE_WRITES_PER_MONTH: "1" })
    const write = await files.write("/a.md", "x")
    await expectError(await files.put("/b.md", "y"), 429, "quota_exceeded")
    expect((await send("POST", `/v2/entries/${write.entry.id}/purge`)).status).toBe(202)
  })

  test("purge requires knowledge:manage and owner: an editor can trash but not purge", async () => {
    const write = await files.write("/a.md", "x")
    const narrow = await fixture.seedKey({ principalId: "principal-alice", capabilities: ["knowledge:read", "knowledge:write"] })
    await expectError(await send("POST", `/v2/entries/${write.entry.id}/purge`, undefined, {}, narrow.token), 403, "forbidden")
    await fixture.admin.query("INSERT INTO space_acl (tenant, space_id, principal_id, role) VALUES ($1, $2, 'principal-carol', 'editor')", [TREE_TENANT, TREE_SPACE])
    const editor = await fixture.seedKey({ principalId: "principal-carol" })
    await expectError(await send("POST", `/v2/entries/${write.entry.id}/purge`, undefined, {}, editor.token), 403, "forbidden")
    expect(await usage("storage_bytes")).toBe(1)
  })

  test("restore brings back the entry with its path, removes the tombstone and emits an event with the path", async () => {
    const write = await files.write("/docs/a.md", "x")
    await files.remove("/docs/a.md")
    const entry = await json(await send("POST", `/v2/entries/${write.entry.id}/restore`))
    expect(entry).toMatchObject({ id: write.entry.id, file: { path: "/docs/a.md" } })
    expect(await treePaths()).toEqual(["/docs/a.md"])
    expect(await (await files.get("/docs/a.md")).text()).toBe("x")
    expect((await fixture.admin.query("SELECT 1 FROM path_tombstones WHERE kind = 'file'")).rows).toEqual([])
    expect((await fixture.admin.query<Json>("SELECT op, path FROM space_change_events ORDER BY seq DESC LIMIT 1")).rows).toEqual([{ op: "restore", path: "/docs/a.md" }])
    expect((await fixture.admin.query("SELECT 1 FROM access_events WHERE action = 'entry.restore'")).rows).toHaveLength(1)
  })

  test("an occupied path is 409 path_conflict and nothing happens; the cleanup job is put back, and restore works once the path is free", async () => {
    const write = await files.write("/a.md", "old")
    await files.remove("/a.md")
    const occupant = await files.write("/a.md", "new")
    await expectError(await send("POST", `/v2/entries/${write.entry.id}/restore`), 409, "path_conflict")
    await expectError(await get(`/v2/entries/${write.entry.id}`), 404, "not_found")
    const cleanup = await fixture.admin.query<{ status: string }>(
      "SELECT status FROM jobs WHERE entry_id = $1 AND stage = 'cleanup' ORDER BY created_at DESC LIMIT 1", [write.entry.id],
    )
    expect(cleanup.rows[0]?.status).toBe("queued")
    await files.remove("/a.md")
    expect(occupant.entry.id).not.toBe(write.entry.id)
    expect(await json(await send("POST", `/v2/entries/${write.entry.id}/restore`))).toMatchObject({ file: { path: "/a.md" } })
  })

  test("restoring a live entry is a no-op; a purged one cannot come back (409); replays with a key work", async () => {
    const receipt = await ingestText()
    const entry = await json(await send("POST", `/v2/entries/${receipt.entry_id}/restore`))
    expect(entry).toMatchObject({ id: receipt.entry_id, file: null })
    expect(await usage("writes")).toBe(2)
    const key = { "idempotency-key": "restore-1" }
    expect(await json(await send("POST", `/v2/entries/${receipt.entry_id}/restore`, undefined, key))).toEqual(
      await json(await send("POST", `/v2/entries/${receipt.entry_id}/restore`, undefined, key)),
    )
    await json(await send("POST", `/v2/entries/${receipt.entry_id}/purge`), 202)
    await expectError(await send("POST", `/v2/entries/${receipt.entry_id}/restore`), 409, "conflict", "deletion_mode")
  })

  test("after purge finishes, titles and paths in restore and revert receipts are erased and a replay with the same key is 410", async () => {
    const first = await files.write("/secret/plan.md", "one")
    await files.write("/secret/plan.md", "two")
    const id = first.entry.id
    const revert = { "idempotency-key": "erase-revert" }
    await json(await send("POST", `/v2/entries/${id}/revert`, { version_id: first.version_id }, revert))
    await processUntilIdle(fixture.engine)
    expect((await files.remove("/secret/plan.md")).status).toBe(200)
    const restore = { "idempotency-key": "erase-restore" }
    await json(await send("POST", `/v2/entries/${id}/restore`, undefined, restore))
    expect(await ledgerText()).toContain("plan.md")
    await json(await send("POST", `/v2/entries/${id}/purge`), 202)
    await processUntilIdle(fixture.engine)
    expect(await ledgerText()).not.toContain("plan.md")
    await expectError(await send("POST", `/v2/entries/${id}/restore`, undefined, restore), 410, "gone")
    await expectError(await send("POST", `/v2/entries/${id}/revert`, { version_id: first.version_id }, revert), 410, "gone")
  })

  test("files/batch receipts change only for purged entries: writes, deletes and 412s are recognized and other files in the batch are kept", async () => {
    const target = await files.write("/secret/plan.md", "one")
    const batch = async (key: string, items: readonly Json[]): Promise<Response> => files.batch(items, { "idempotency-key": key })
    const puts: readonly (readonly [string, readonly Json[]])[] = [
      ["erase-write", [{ op: "put", path: "/secret/plan.md", content: "two" }, { op: "put", path: "/keep-1.md", content: "keep" }]],
      ["erase-412", [{ op: "put", path: "/secret/plan.md", content: "x", if_match: "\"ver_nope\"" }, { op: "put", path: "/keep-2.md", content: "keep" }]],
      ["erase-delete", [{ op: "delete", path: "/secret/plan.md" }, { op: "put", path: "/keep-3.md", content: "keep" }]],
    ]
    const before: Json[] = []
    for (const [key, items] of puts) before.push(await json(await batch(key, items)))
    expect(await ledgerText()).toContain("plan.md")
    await json(await send("POST", `/v2/entries/${target.entry.id}/purge`), 202)
    await processUntilIdle(fixture.engine)
    expect(await ledgerText()).not.toContain("plan.md")
    for (const [index, [key, items]] of puts.entries()) {
      const { data } = await json<{ data: readonly Json[] }>(await batch(key, items))
      expect(data[0]).toMatchObject({ path: "/", status: 410, error: { code: "gone", status: 410, retryable: false } })
      // The receipts are identical except `write.status`, which is read live and not stored in the ledger.
      expect(withoutStatus(data[1])).toEqual(withoutStatus((before[index] as { data: readonly Json[] }).data[1]))
    }
  })

  test("with the developer API off, purge does not scan the idempotency ledger for files/batch receipts", async () => {
    const target = await files.write("/secret/plan.md", "one")
    await json(await files.batch([{ op: "put", path: "/secret/plan.md", content: "two" }], { "idempotency-key": "app-purge" }))
    const appEngine = withEngineTenant({ ...fixture.engine, env: { ...fixture.engine.env, MIRABASE_DEVELOPER_API: "off" } }, TREE_TENANT)
    expect(await deleteEntry(appEngine, target.entry.id, "purge")).toBeDefined()
    await processUntilIdle(appEngine)
    expect((await fixture.admin.query("SELECT phase FROM lifecycle_purges WHERE entry_id = $1", [target.entry.id])).rows).toEqual([{ phase: "completed" }])
    expect(await ledgerText()).toContain("plan.md")
  })

  test("after purge finishes, a retry with the same key returns the same job; no key or another key is 404", async () => {
    const write = await files.write("/a.md", "bytes")
    const key = { "idempotency-key": "purge-replay" }
    const receipt = await json<{ job_id: string }>(await send("POST", `/v2/entries/${write.entry.id}/purge`, undefined, key), 202)
    await processUntilIdle(fixture.engine)
    expect(await json(await send("POST", `/v2/entries/${write.entry.id}/purge`, undefined, key), 202)).toEqual(receipt)
    await expectError(await send("POST", `/v2/entries/${write.entry.id}/purge`), 404, "not_found")
    await expectError(await send("POST", `/v2/entries/${write.entry.id}/purge`, undefined, { "idempotency-key": "purge-other" }), 404, "not_found")
    expect(await usage("storage_bytes")).toBe(0)
  })

  test("with the entry in trash, retries of rollback and reprocess with the same key return the first receipt, not 404", async () => {
    const first = await files.write("/a.md", "one")
    await files.write("/a.md", "two")
    await processUntilIdle(fixture.engine)
    const id = first.entry.id
    const retry = { "idempotency-key": "reprocess-replay" }
    const job = await json(await send("POST", `/v2/entries/${id}/reprocess`, undefined, retry), 202)
    await processUntilIdle(fixture.engine)
    const key = { "idempotency-key": "revert-replay" }
    const reverted = await json(await send("POST", `/v2/entries/${id}/revert`, { version_id: first.version_id }, key))
    await processUntilIdle(fixture.engine)
    expect((await files.remove("/a.md")).status).toBe(200)
    expect(await json(await send("POST", `/v2/entries/${id}/revert`, { version_id: first.version_id }, key))).toEqual(reverted)
    // The replay returns the first receipt; `status` is read live each time, and an entry in trash is invisible, so it
    // is omitted.
    const { status: _status, ...receipt } = job as Json & { status?: unknown }
    expect(await json(await send("POST", `/v2/entries/${id}/reprocess`, undefined, retry), 202)).toEqual(receipt)
    await expectError(await send("POST", `/v2/entries/${id}/revert`, { version_id: first.version_id }, { "idempotency-key": "revert-new" }), 404, "not_found")
  })

  test("a replay still passes target authorization: after the ACL is withdrawn it is 404, the same as a nonexistent entry", async () => {
    await fixture.admin.query("INSERT INTO space_acl (tenant, space_id, principal_id, role) VALUES ($1, $2, 'principal-carol', 'editor')", [TREE_TENANT, TREE_SPACE])
    const editor = await fixture.seedKey({ principalId: "principal-carol" })
    const first = await files.write("/a.md", "one")
    await files.write("/a.md", "two")
    const key = { "idempotency-key": "acl-replay" }
    const body = { version_id: first.version_id }
    await json(await send("POST", `/v2/entries/${first.entry.id}/revert`, body, key, editor.token))
    await fixture.admin.query("DELETE FROM space_acl WHERE principal_id = 'principal-carol' AND space_id = $1", [TREE_SPACE])
    await expectError(await send("POST", `/v2/entries/${first.entry.id}/revert`, body, key, editor.token), 404, "not_found")
    const missing = await send("POST", "/v2/entries/ent_missing/revert", body, key, editor.token)
    await expectError(missing, 404, "not_found")
  })

  test("an entry without a path can be restored too: one tombstoned by id takes the same path", async () => {
    const receipt = await ingestText()
    await fixture.admin.query("UPDATE entries SET deleted = TRUE, deletion_status = 'cleanup_pending', deletion_mode = 'delete' WHERE id = $1", [receipt.entry_id])
    expect(await json(await send("POST", `/v2/entries/${receipt.entry_id}/restore`))).toMatchObject({ id: receipt.entry_id })
    expect((await fixture.admin.query("SELECT 1 FROM access_events WHERE action = 'entry.restore'")).rows).toHaveLength(1)
  })
})

describe("boundaries", () => {
  async function foreignEntry(): Promise<{ readonly entryId: string; readonly versionId: string; readonly jobId: string }> {
    await fixture.admin.query(
      `INSERT INTO collections (id, tenant, name, owner_principal_id) VALUES ($1, $2, 'foreign', 'principal-alice')`, [OTHER_SPACE, TREE_TENANT],
    )
    const { entry_id: entryId, version_id: versionId, job_id: jobId } = await json<Receipt>(
      await send("POST", `/v2/spaces/${OTHER_SPACE}/ingest`, { kind: "text", text: "foreign body" }), 202,
    )
    return { entryId, versionId, jobId }
  }

  test("a narrowed key gets 404 on every route, and an unnarrowed key passes the same routes as a control", async () => {
    const { entryId, versionId, jobId } = await foreignEntry()
    const bound = await fixture.seedKey({ principalId: "principal-alice", allowedSpaceIds: [TREE_SPACE] })
    const routes: readonly (readonly [string, string, unknown?])[] = [
      ["GET", `/v2/entries/${entryId}`],
      ["DELETE", `/v2/entries/${entryId}`],
      ["GET", `/v2/entries/${entryId}/content`],
      ["GET", `/v2/entries/${entryId}/content-url`],
      ["GET", `/v2/entries/${entryId}/processing`],
      ["GET", `/v2/entries/${entryId}/diff?from=${versionId}`],
      ["GET", `/v2/entries/${entryId}/lineage`],
      ["GET", `/v2/entries/${entryId}/versions`],
      ["GET", `/v2/entries/${entryId}/versions/${versionId}`],
      ["GET", `/v2/jobs/${jobId}`],
      ["PATCH", `/v2/entries/${entryId}`, { title: "x" }],
      ["PATCH", `/v2/entries/${entryId}/versions/${versionId}/message`, { message: "x" }],
      ["POST", `/v2/entries/${entryId}/revert`, { version_id: versionId }],
      ["POST", `/v2/entries/${entryId}/reprocess`],
      ["POST", `/v2/entries/${entryId}/purge`],
      ["POST", `/v2/entries/${entryId}/restore`],
      ["POST", `/v2/spaces/${OTHER_SPACE}/ingest`, { kind: "text", text: "x" }],
    ]
    for (const [method, path, body] of routes) {
      const response = await send(method, path, body, {}, bound.token)
      expect(response.status, `${method} ${path}`).toBe(404)
    }
    expect(await versionCount(entryId)).toBe(1)
    const listed = await json<{ data: readonly Json[] }>(await get("/v2/entries?limit=100", bound.token))
    expect(listed.data.map((entry) => entry["id"])).not.toContain(entryId)
    expect((await get(`/v2/entries/${entryId}`)).status).toBe(200)
    expect((await send("POST", `/v2/entries/${entryId}/restore`)).status).toBe(200)
  })

  test("an entry invisible to another principal is 404; a read-only key cannot write and a key without the read capability cannot read", async () => {
    const { entry_id: entryId } = await ingestText()
    const stranger = await fixture.seedKey({ principalId: "principal-carol" })
    await expectError(await get(`/v2/entries/${entryId}`, stranger.token), 404, "not_found")
    await expectError(await send("POST", `/v2/entries/${entryId}/purge`, undefined, {}, stranger.token), 404, "not_found")
    const readOnly = await fixture.seedKey({ principalId: "principal-alice", capabilities: ["knowledge:read"] })
    for (const [method, path, body] of [
      ["PATCH", `/v2/entries/${entryId}`, { title: "x" }],
      ["DELETE", `/v2/entries/${entryId}`, undefined],
      ["POST", `/v2/entries/${entryId}/reprocess`, undefined],
      ["POST", `/v2/entries/${entryId}/restore`, undefined],
      ["POST", INGEST, { kind: "text", text: "x" }],
    ] as const) await expectError(await send(method, path, body, {}, readOnly.token), 403, "forbidden")
    const noRead = await fixture.seedKey({ principalId: "principal-alice", capabilities: ["knowledge:write"] })
    await expectError(await get(`/v2/entries/${entryId}`, noRead.token), 403, "forbidden")
    await expectError(await get("/v2/entries", noRead.token), 403, "forbidden")
  })

  test("write routes by id also take a Space write slot", async () => {
    open({ MIRABASE_DEVELOPER_SPACE_WRITE_CONCURRENCY: "1", MIRABASE_DEVELOPER_SLOT_WAIT_MS: "1" })
    const { entry_id: entryId } = await ingestText()
    const original = fixture.engine.l0.put.bind(fixture.engine.l0)
    let release = (): void => undefined
    const gate = new Promise<void>((resolve) => { release = resolve })
    let entered = false
    vi.spyOn(fixture.engine.l0, "put").mockImplementationOnce(async (key, body, meta) => {
      entered = true
      await gate
      return original(key, body, meta)
    })
    const holding = files.put("/holding.md", "holding the slot")
    await vi.waitFor(() => { expect(entered).toBe(true) })
    await expectError(await send("POST", `/v2/entries/${entryId}/purge`), 429, "rate_limited")
    await expectError(await send("PATCH", `/v2/entries/${entryId}`, { title: "x" }), 429, "rate_limited")
    await expectError(await send("DELETE", `/v2/entries/${entryId}`), 429, "rate_limited")
    release()
    expect((await holding).status).toBe(201)
  })
})

describe("summary", () => {
  test("the two entry reads carry entries.summary when one exists; write receipts and other reads do not", async () => {
    const receipt = await ingestText()
    await processUntilIdle(fixture.engine)
    const before = await json<Json>(await get(`/v2/entries/${receipt.entry_id}`))
    expect(before["summary"]).toBeUndefined()
    // The summarize side stage writes the column; no model is called to read it.
    await fixture.admin.query("UPDATE entries SET summary = $2 WHERE id = $1", [receipt.entry_id, "- 第一行标题的要点"])
    expect((await json<Json>(await get(`/v2/entries/${receipt.entry_id}`)))["summary"]).toBe("- 第一行标题的要点")
    const page = await json<{ data: readonly Json[] }>(await get(`/v2/entries?space_id=${TREE_SPACE}`))
    expect(page.data.find((entry) => entry["id"] === receipt.entry_id)?.["summary"]).toBe("- 第一行标题的要点")
    const patched = await json<Json>(await send("PATCH", `/v2/entries/${receipt.entry_id}`, { memory_exclude: true }))
    expect(patched["summary"]).toBeUndefined()
    await fixture.admin.query("UPDATE entries SET summary = '  ' WHERE id = $1", [receipt.entry_id])
    expect((await json<Json>(await get(`/v2/entries/${receipt.entry_id}`)))["summary"]).toBeUndefined()
  })
})
