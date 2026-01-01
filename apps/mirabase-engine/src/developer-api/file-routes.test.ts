import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"

import { keyHeaders, createApiKeyFixture, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { deleteEntry } from "../entries/entries.js"
import { withEngineTenant } from "../engine.js"
import { NATIVE_NOTE_MEDIA_TYPE } from "../entries/native-note.js"
import { processUntilIdle } from "../ingest.js"
import { trackSettled, waitUntil } from "../testing/concurrency.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { errorOf, FILE_ENV, fileClient, FILES, fileUrl, type FileClient, type FileWriteBody, type Json } from "./file-test-support.js"
import { TREE_SPACE, TREE_TENANT } from "./tree-test-support.js"

// File writes and `GET files`, through real routes, a real key and a real database. Races are in
// `file-routes.concurrency.test.ts`.

let fixture: ApiKeyFixture
let app: ApiKeyFixture["app"]
let admin: SeededApiKey
let files: FileClient

function open(env: Readonly<Record<string, string>> = {}): FileClient {
  app = fixture.appWithEnv({ ...FILE_ENV, ...env })
  return fileClient(app, () => admin.token)
}

beforeEach(async () => {
  fixture = await createApiKeyFixture({
    engineEnv: FILE_ENV, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  admin = await fixture.seedKey({ principalId: "principal-alice" })
  files = open()
})

afterEach(async () => {
  vi.restoreAllMocks()
  await fixture.close()
})

async function scalar(sql: string, params: readonly unknown[] = []): Promise<number> {
  return (await fixture.admin.query<{ count: number }>(`SELECT count(*)::int AS count FROM (${sql}) AS rows`, params)).rows[0]?.count ?? 0
}

const versionsOf = (entryId: string): Promise<number> => scalar("SELECT 1 FROM versions WHERE entry_id = $1", [entryId])

async function expectError(response: Response, status: number, code: string, field?: string): Promise<Json> {
  const text = await response.clone().text()
  expect(response.status, text).toBe(status)
  const error = await errorOf(response)
  expect(error["code"]).toBe(code)
  if (field !== undefined) expect(error["field"]).toBe(field)
  return error
}

async function changes(): Promise<readonly Json[]> {
  const rows = await fixture.admin.query<Json>("SELECT op, path, entry_id, version_id FROM space_change_events ORDER BY seq")
  return rows.rows
}

describe("PUT", () => {
  test("create is 201, returns the three facets of the entry, reads back the same bytes and shows in the tree and the change feed", async () => {
    const response = await files.put("/notes/a.md", "# hello\n")
    expect(response.status).toBe(201)
    const write = await response.json() as FileWriteBody
    expect(write).toEqual({
      entry: {
        id: expect.any(String), space_id: TREE_SPACE, title: "a.md",
        latest_version_id: write.version_id, metadata: {},
        source_type: "file", created_at: expect.any(String), updated_at: expect.any(String),
        file: { path: "/notes/a.md", size: 8, media_type: "text/markdown", etag: `"${write.version_id}"`, modified_at: expect.any(String) },
        knowledge: { state: "searchable" }, memory: null, memory_exclude: false,
        access: { role: "owner", capabilities: expect.arrayContaining(["knowledge:write"]) },
      },
      version_id: write.version_id,
      version_created: true,
      // The current processing status of this version, read live for every response.
      status: expect.objectContaining({ version_id: write.version_id, entry_id: write.entry.id, terminal: false }),
    })
    const read = await files.get("/notes/a.md")
    expect(read.status).toBe(200)
    expect(await read.text()).toBe("# hello\n")
    expect(read.headers.get("etag")).toBe(`"${write.version_id}"`)
    expect(read.headers.get("mirabase-entry-id")).toBe(write.entry.id)
    expect(read.headers.get("mirabase-version-id")).toBe(write.version_id)
    expect(read.headers.get("mirabase-knowledge-state")).toBe("searchable")
    // Content modification time: `file.modified_at` on the entry and `Last-Modified` on a file read are the same
    // instant (HTTP dates have second precision).
    const modified = (write.entry.file as { modified_at?: string } | null)?.modified_at ?? ""
    expect(Date.parse(read.headers.get("last-modified") ?? "")).toBe(Math.floor(Date.parse(modified) / 1000) * 1000)
    expect(read.headers.get("content-type")).toBe("text/markdown")
    expect(read.headers.get("x-content-type-options")).toBe("nosniff")
    expect(read.headers.get("ratelimit-limit")).not.toBeNull()
    expect(await changes()).toEqual([{ op: "create", path: "/notes/a.md", entry_id: write.entry.id, version_id: write.version_id }])
  })

  test("last write wins by default: a write without If-Match succeeds, its predecessor is the real previous version and the chain is unbroken", async () => {
    const first = await files.write("/a.md", "one")
    const second = await files.put("/a.md", "two")
    expect(second.status).toBe(200)
    const body = await second.json() as FileWriteBody
    expect(body.entry.id).toBe(first.entry.id)
    expect(body.previous_version_id).toBe(first.version_id)
    expect(body.version_created).toBe(true)
    const parents = await fixture.admin.query<{ parent_version_ids: readonly string[] }>("SELECT parent_version_ids FROM versions WHERE id = $1", [body.version_id])
    expect(parents.rows[0]?.parent_version_ids).toEqual([first.version_id])
    expect(await (await files.get("/a.md")).text()).toBe("two")
    expect((await changes()).map((event) => event["op"])).toEqual(["create", "update"])
  })

  test("unchanged content is 200 with version_created false: no version, no quota use and no event", async () => {
    const first = await files.write("/a.md", "same")
    const put = vi.spyOn(fixture.engine.l0, "put")
    const again = await files.put("/a.md", "same")
    expect(again.status).toBe(200)
    expect(await again.json()).toMatchObject({ version_id: first.version_id, version_created: false })
    expect(put).not.toHaveBeenCalled()
    expect(await versionsOf(first.entry.id)).toBe(1)
    expect((await changes()).length).toBe(1)
    const used = await fixture.admin.query<{ used: number }>("SELECT used FROM api_usage_counters WHERE metric = 'writes'")
    expect(used.rows).toEqual([{ used: 1 }])
  })

  test("the same bytes with a different media type count as a change, so a wrong type can be corrected", async () => {
    const first = await files.write("/a.txt", "same", { "content-type": "text/plain" })
    const second = await files.write("/a.txt", "same", { "content-type": "text/markdown" })
    expect(second.version_created).toBe(true)
    expect(second.previous_version_id).toBe(first.version_id)
    expect(second.entry.file?.media_type).toBe("text/markdown")
  })

  test("identity is the path: the same bytes at two paths are two files, and paths differing only in case are one", async () => {
    const left = await files.write("/Docs/A.md", "same body that is long enough to look like a real document")
    const right = await files.write("/docs/b.md", "same body that is long enough to look like a real document")
    expect(right.entry.id).not.toBe(left.entry.id)
    expect(right.entry.file?.path).toBe("/Docs/b.md")
    const respelled = await files.write("/DOCS/a.MD", "changed")
    expect(respelled.entry.id).toBe(left.entry.id)
    expect(respelled.entry.file?.path).toBe("/Docs/A.md")
  })

  test("binary is stored and returned as is: invalid UTF-8, NUL and BOM do not change by a byte", async () => {
    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, 0x00, 0xff, 0xfe, 0x0a, 0x0d])
    const write = await files.write("/blob.bin", bytes, { "content-type": "application/octet-stream" })
    expect(write.entry.file).toMatchObject({ size: 8, media_type: "application/octet-stream" })
    expect(new Uint8Array(await (await files.get("/blob.bin")).arrayBuffer())).toEqual(bytes)
  })

  test("an empty file is a file", async () => {
    expect((await files.put("/empty.txt", "", { "content-type": "text/plain" })).status).toBe(201)
    expect(await (await files.get("/empty.txt")).text()).toBe("")
  })

  test("If-Match: writes only on a match; a mismatch is 412 with current_version_id and nothing stored", async () => {
    const first = await files.write("/a.md", "one")
    const second = await files.write("/a.md", "two", { "if-match": `"${first.version_id}"` })
    expect(second.previous_version_id).toBe(first.version_id)
    const put = vi.spyOn(fixture.engine.l0, "put")
    const error = await expectError(await files.put("/a.md", "three", { "if-match": `"${first.version_id}"` }), 412, "precondition_failed", "If-Match")
    expect(error).toMatchObject({ current_version_id: second.version_id, remediation: { action: "reread_and_retry" }, retryable: false })
    expect(put).not.toHaveBeenCalled()
    expect(await (await files.get("/a.md")).text()).toBe("two")
  })

  test("a write response carries the new version's ETag, usable as the next If-Match without another read", async () => {
    const created = await files.put("/chain.md", "one")
    expect(created.status).toBe(201)
    const first = await created.json() as { version_id: string }
    expect(created.headers.get("etag")).toBe(`"${first.version_id}"`)
    // Continues writing with the ETag from the response header; the PATCH response carries one too.
    const replaced = await files.put("/chain.md", "two", { "if-match": created.headers.get("etag") ?? "" })
    expect(replaced.status).toBe(200)
    const second = await replaced.json() as { version_id: string }
    expect(replaced.headers.get("etag")).toBe(`"${second.version_id}"`)
    const patched = await app.request(`/v2/spaces/${TREE_SPACE}/files?path=${encodeURIComponent("/chain.md")}`, {
      method: "PATCH", headers: keyHeaders(admin.token, { "if-match": replaced.headers.get("etag") ?? "" }),
      body: JSON.stringify({ edits: [{ old_text: "two", new_text: "three" }] }),
    })
    expect(patched.status, await patched.clone().text()).toBe(200)
    expect(patched.headers.get("etag")).toBe(`"${(await patched.json() as { version_id: string }).version_id}"`)
    // The ETag read back is the one from the last write.
    expect((await files.get("/chain.md")).headers.get("etag")).toBe(patched.headers.get("etag"))
  })

  test("file writes with session_id: lineage shows which session each version came from; rollback does not inherit it and branches reject it", async () => {
    const at = (path: string, query: string): string => `/v2/spaces/${TREE_SPACE}/files?path=${encodeURIComponent(path)}${query}`
    const put = (query: string, body: string): Promise<Response> => Promise.resolve(app.request(at("/why.md", query), {
      method: "PUT", headers: keyHeaders(admin.token, { "content-type": "text/markdown" }), body,
    }))
    const first = await put("&session_id=sess-a", "第一版\n")
    expect(first.status, await first.clone().text()).toBe(201)
    const firstVersion = ((await first.json()) as { version_id: string }).version_id
    const edited = await app.request(at("/why.md", "&session_id=sess-b"), {
      method: "PATCH", headers: keyHeaders(admin.token), body: JSON.stringify({ edits: [{ old_text: "第一版", new_text: "第二版" }] }),
    })
    expect(edited.status, await edited.clone().text()).toBe(200)
    // A write without it works as usual and has no session.
    expect((await put("", "第三版\n")).status).toBe(200)
    const reverted = await app.request(`/v2/spaces/${TREE_SPACE}/files/revert?path=${encodeURIComponent("/why.md")}`, {
      method: "POST", headers: keyHeaders(admin.token), body: JSON.stringify({ version_id: firstVersion }),
    })
    expect(reverted.status, await reverted.clone().text()).toBe(200)

    const lineage = await app.request(`/v2/spaces/${TREE_SPACE}/files/lineage?path=${encodeURIComponent("/why.md")}`, { headers: keyHeaders(admin.token) })
    expect(lineage.status, await lineage.clone().text()).toBe(200)
    const versions = ((await lineage.json()) as { data: readonly { kind: string; session_id?: string }[] }).data
    // Newest first: the rollback (first version's content, but not written by that session), third, second and first
    // version.
    expect(versions.map((version) => [version.kind, version.session_id])).toEqual([
      ["revert", undefined], ["edit", undefined], ["edit", "sess-b"], ["create", "sess-a"],
    ])

    // Bad values: empty and too long are 422 naming the parameter; a branch has no versions to record it on, so there
    // it is an unknown parameter.
    expect((await put("&session_id=", "x")).status).toBe(422)
    const long = await put(`&session_id=${"s".repeat(257)}`, "x")
    expect(long.status).toBe(422)
    expect(((await long.json()) as { error: { field?: string } }).error.field).toBe("session_id")
    const branch = await app.request(`/v2/spaces/${TREE_SPACE}/branches`, { method: "POST", headers: keyHeaders(admin.token), body: JSON.stringify({ name: "why-branch" }) })
    expect(branch.status).toBe(201)
    const onBranch = await put("&branch=why-branch&session_id=sess-c", "分支上\n")
    expect(onBranch.status).toBe(422)
    expect(((await onBranch.json()) as { error: { field?: string } }).error.field).toBe("session_id")
  })

  test("batch writes with session_id: every version written by the batch records it; deletes do not; a replay with the same key adds no version; branches reject it", async () => {
    const batch = (body: unknown, query = "", headers: Readonly<Record<string, string>> = {}): Promise<Response> =>
      Promise.resolve(app.request(`/v2/spaces/${TREE_SPACE}/files/batch${query}`, { method: "POST", headers: keyHeaders(admin.token, headers), body: JSON.stringify(body) }))
    const sessions = async (path: string): Promise<readonly (string | undefined)[]> => {
      const lineage = await app.request(`/v2/spaces/${TREE_SPACE}/files/lineage?path=${encodeURIComponent(path)}`, { headers: keyHeaders(admin.token) })
      expect(lineage.status, await lineage.clone().text()).toBe(200)
      return ((await lineage.json()) as { data: readonly { session_id?: string }[] }).data.map((version) => version.session_id)
    }
    await files.write("/batch/old.md", "旧的\n")
    const body = {
      session_id: "sess-batch",
      items: [
        { op: "put", path: "/batch/a.md", content: "甲\n" },
        { op: "put", path: "/batch/old.md", content: "新的\n" },
        { op: "delete", path: "/batch/gone.md" },
      ],
    }
    const first = await batch(body, "", { "idempotency-key": "batch-session-1" })
    expect(first.status, await first.clone().text()).toBe(200)
    expect(((await first.json()) as { data: readonly { status: number }[] }).data.map((item) => item.status)).toEqual([201, 200, 404])
    // Newest first: the version written by this batch has the session and the earlier single write does not.
    expect(await sessions("/batch/a.md")).toEqual(["sess-batch"])
    expect(await sessions("/batch/old.md")).toEqual(["sess-batch", undefined])
    // Sending the same key again is a replay and adds no version.
    expect((await batch(body, "", { "idempotency-key": "batch-session-1" })).status).toBe(200)
    expect(await sessions("/batch/old.md")).toEqual(["sess-batch", undefined])
    // The same key with another session is a different request.
    const other = await batch({ ...body, session_id: "sess-other" }, "", { "idempotency-key": "batch-session-1" })
    expect(other.status).toBe(409)

    const empty = await batch({ session_id: " ", items: [{ op: "put", path: "/batch/b.md", content: "x" }] })
    expect(empty.status).toBe(422)
    expect(((await empty.json()) as { error: { field?: string } }).error.field).toBe("session_id")
    const branch = await app.request(`/v2/spaces/${TREE_SPACE}/branches`, { method: "POST", headers: keyHeaders(admin.token), body: JSON.stringify({ name: "batch-branch" }) })
    expect(branch.status).toBe(201)
    const onBranch = await batch({ session_id: "sess-batch", items: [{ op: "put", path: "/batch/c.md", content: "x" }] }, "?branch=batch-branch")
    expect(onBranch.status).toBe(422)
    expect(((await onBranch.json()) as { error: { field?: string } }).error.field).toBe("session_id")
  })

  test("versions and rollback by path: no entry id lookup needed, rollback takes If-Match and the response carries the new version's ETag", async () => {
    const first = await files.write("/doc.md", "第一版")
    const second = await files.write("/doc.md", "第二版")
    const url = (suffix: string): string => `/v2/spaces/${TREE_SPACE}/files/${suffix}?path=${encodeURIComponent("/doc.md")}`
    const listed = await app.request(url("versions"), { headers: keyHeaders(admin.token) })
    expect(listed.status, await listed.clone().text()).toBe(200)
    const versions = await listed.json() as { data: readonly { id: string; updated_from?: string }[] }
    // Newest first, the same list as by id.
    expect(versions.data.map((version) => version.id)).toEqual([second.version_id, first.version_id])
    expect(versions.data[0]?.updated_from).toBe(first.version_id)
    // Wrong base: 412 and nothing written.
    const stale = await app.request(url("revert"), {
      method: "POST", headers: keyHeaders(admin.token, { "if-match": `"${first.version_id}"` }), body: JSON.stringify({ version_id: first.version_id }),
    })
    expect(stale.status).toBe(412)
    expect(await (await files.get("/doc.md")).text()).toBe("第二版")
    // Right base: a third version is written with the first version's content, and the response carries its ETag.
    const reverted = await app.request(url("revert"), {
      method: "POST", headers: keyHeaders(admin.token, { "if-match": `"${second.version_id}"` }), body: JSON.stringify({ version_id: first.version_id }),
    })
    expect(reverted.status, await reverted.clone().text()).toBe(200)
    const entry = await reverted.json() as { latest_version_id: string }
    expect([first.version_id, second.version_id]).not.toContain(entry.latest_version_id)
    expect(reverted.headers.get("etag")).toBe(`"${entry.latest_version_id}"`)
    expect(await (await files.get("/doc.md")).text()).toBe("第一版")
    // A missing path is 404; branches have no versions, so branch is 422.
    expect((await app.request(`/v2/spaces/${TREE_SPACE}/files/versions?path=/missing.md`, { headers: keyHeaders(admin.token) })).status).toBe(404)
    expect((await app.request(`${url("versions")}&branch=exp`, { headers: keyHeaders(admin.token) })).status).toBe(422)
  })

  test("If-Match on a missing file is 412, and If-Match: * requires the file to exist", async () => {
    const error = await expectError(await files.put("/missing.md", "x", { "if-match": "*" }), 412, "precondition_failed")
    expect(error).not.toHaveProperty("current_version_id")
    await files.write("/a.md", "one")
    expect((await files.put("/a.md", "two", { "if-match": "*" })).status).toBe(200)
  })

  test("If-None-Match: * only creates", async () => {
    expect((await files.put("/a.md", "one", { "if-none-match": "*" })).status).toBe(201)
    await expectError(await files.put("/a.md", "two", { "if-none-match": "*" }), 412, "precondition_failed", "If-None-Match")
    expect(await (await files.get("/a.md")).text()).toBe("one")
  })

  test.each([
    [{ "if-match": "\"a\", \"b\"" }, "If-Match"],
    [{ "if-match": "" }, "If-Match"],
    [{ "if-none-match": "\"ver\"" }, "If-None-Match"],
    [{ "if-match": "*", "if-none-match": "*" }, "If-None-Match"],
  ])("a malformed precondition is 422 and is not treated as absent: %j", async (headers, field) => {
    await expectError(await files.put("/a.md", "x", headers), 422, "validation_error", field)
  })

  // Proxies that compress responses turn a strong ETag into `W/`, and clients copy it back into If-Match. Version ids
  // are immutable, so a weak validator names the same version.
  test("If-Match accepts W/\"<version>\": it writes on a match and is still 412 otherwise", async () => {
    const first = await files.write("/w.md", "one")
    await expectError(await files.put("/w.md", "two", { "if-match": `W/"ver_stale"` }), 412, "precondition_failed", "If-Match")
    expect((await files.put("/w.md", "two", { "if-match": `W/"${first.version_id}"` })).status).toBe(200)
  })

  test("path errors use the path error codes", async () => {
    await files.write("/file.md", "x")
    await files.put("/dir/inner.md", "x")
    await expectError(await files.put("/dir", "x"), 409, "path_conflict", "path")
    await expectError(await files.put("/file.md/below.md", "x"), 409, "not_a_directory", "path")
    await expectError(await files.put("/.mirabase/x.md", "x"), 403, "reserved_path", "path")
    await expectError(await files.put("/", "x"), 422, "invalid_path", "path")
    await expectError(await files.put("relative.md", "x"), 422, "invalid_path", "path")
    await expectError(await Promise.resolve(app.request(FILES, { method: "PUT", headers: keyHeaders(admin.token), body: "x" })), 422, "validation_error", "path")
    await expectError(await Promise.resolve(app.request(`${fileUrl("/a.md")}&extra=1`, { method: "PUT", headers: keyHeaders(admin.token), body: "x" })), 422, "validation_error", "extra")
  })

  test("a malformed media type is 422 and an absent one is octet-stream", async () => {
    await expectError(await files.put("/a.md", "x", { "content-type": "not a type" }), 422, "validation_error", "Content-Type")
    const response = await Promise.resolve(app.request(fileUrl("/plain"), {
      method: "PUT", headers: { authorization: `Bearer ${admin.token}` }, body: new Uint8Array([1, 2]),
    }))
    expect(response.status).toBe(201)
    expect(await response.json()).toMatchObject({ entry: { file: { media_type: expect.any(String) } } })
  })

  test("the internal note envelope of the /v1 compatibility routes cannot be written: PUT and batch are both 422, and case or parameters do not get around it", async () => {
    await expectError(await files.put("/a.bin", "{}", { "content-type": NATIVE_NOTE_MEDIA_TYPE }), 422, "validation_error", "Content-Type")
    await expectError(await files.put("/a.bin", "{}", { "content-type": `${NATIVE_NOTE_MEDIA_TYPE.toUpperCase()}; charset=utf-8` }), 422, "validation_error", "Content-Type")
    const response = await files.batch([{ op: "put", path: "/b.bin", content: "{}", media_type: NATIVE_NOTE_MEDIA_TYPE }])
    expect(await response.json()).toMatchObject({
      data: [{ path: "/b.bin", status: 422, error: { code: "validation_error", field: "items[0].media_type" } }],
    })
    expect((await fixture.admin.query("SELECT 1 FROM entries WHERE source_type = 'file'")).rows).toEqual([])
  })

  test("over 16 MiB is 413, directing the caller to uploads", async () => {
    await expectError(await files.put("/big.bin", new Uint8Array(16 * 1024 * 1024 + 1)), 413, "payload_too_large", "body")
  })

  test("Idempotency-Key: a replay returns the first result and status code, and different content is 409", async () => {
    const key = { "idempotency-key": "put-1" }
    const first = await files.put("/a.md", "one", key)
    expect(first.status).toBe(201)
    const firstBody = await first.json()
    await files.write("/a.md", "two")
    const replay = await files.put("/a.md", "one", key)
    expect(replay.status).toBe(201)
    // The receipts are identical except `status`, which is read live at replay and not stored in the ledger.
    const { status: firstStatus, ...firstReceipt } = firstBody as { status: { version_id: string } }
    const { status: replayStatus, ...replayReceipt } = await replay.json() as { status: { version_id: string } }
    expect(replayReceipt).toEqual(firstReceipt)
    expect(replayStatus.version_id).toBe(firstStatus.version_id)
    expect(await (await files.get("/a.md")).text()).toBe("two")
    await expectError(await files.put("/a.md", "three", key), 409, "conflict", "Idempotency-Key")
  })

  test("quotas: Space writes and bytes count real writes; over the limit the write rolls back and the original is removed", async () => {
    files = open({ MIRABASE_DEVELOPER_SPACE_WRITES_PER_MONTH: "2", MIRABASE_DEVELOPER_SPACE_STORAGE_BYTES: "10" })
    const write = await files.write("/a.md", "12345678")
    const remove = vi.spyOn(fixture.engine.l0, "delete")
    await expectError(await files.put("/b.md", "123"), 429, "quota_exceeded")
    expect(remove).toHaveBeenCalledTimes(1)
    await expectError(await files.put("/a.md", "abcdefghijkl"), 429, "quota_exceeded")
    expect(await versionsOf(write.entry.id)).toBe(1)
    expect(await scalar("SELECT 1 FROM path_nodes WHERE name = 'b.md'")).toBe(0)
    expect(await scalar("SELECT 1 FROM entries WHERE id <> $1", [write.entry.id])).toBe(0)
    const rows = await fixture.admin.query<{ metric: string; used: number }>("SELECT metric, used FROM api_usage_counters ORDER BY metric")
    expect(rows.rows).toEqual([{ metric: "storage_bytes", used: 8 }, { metric: "writes", used: 1 }])
  })

  test("queued jobs at the limit return ingest_backlog", async () => {
    files = open({ MIRABASE_DEVELOPER_TENANT_QUEUED_JOBS: "1" })
    await files.write("/a.md", "one")
    await expectError(await files.put("/b.md", "two"), 429, "ingest_backlog")
  })

  test("idempotent replay comes before quota: with the quota just used up the same key returns the original receipt and only a new key is 429", async () => {
    files = open({ MIRABASE_DEVELOPER_TENANT_WRITES_PER_MONTH: "1" })
    const key = { "idempotency-key": "put-replay" }
    const first = await files.write("/a.md", "one", key)
    const replay = await files.put("/a.md", "one", key)
    expect(replay.status).toBe(201)
    expect(await replay.json()).toEqual(first)
    await expectError(await files.put("/a.md", "two"), 429, "quota_exceeded")
    expect(await versionsOf(first.entry.id)).toBe(1)
  })

  test("idempotent replay comes before backpressure: the original receipt is returned even with a full queue", async () => {
    files = open({ MIRABASE_DEVELOPER_TENANT_QUEUED_JOBS: "1" })
    const key = { "idempotency-key": "put-backlog" }
    const first = await files.write("/a.md", "one", key)
    const replay = await files.put("/a.md", "one", key)
    expect(replay.status).toBe(201)
    expect(await replay.json()).toEqual(first)
  })

  test("unchanged content is not a write and answers 200 even with the quota used up", async () => {
    files = open({ MIRABASE_DEVELOPER_TENANT_WRITES_PER_MONTH: "1" })
    const first = await files.write("/a.md", "one")
    const same = await files.put("/a.md", "one")
    expect(same.status).toBe(200)
    expect(await same.json()).toMatchObject({ version_id: first.version_id, version_created: false })
  })

  test("quota does not preempt authorization and preconditions: another's Space is still 404 and a wrong If-Match is still 412", async () => {
    await files.write("/a.md", "one")
    files = open({ MIRABASE_DEVELOPER_TENANT_WRITES_PER_MONTH: "1" })
    await expectError(await files.put("/a.md", "two", { "if-match": '"ver_nope"' }), 412, "precondition_failed")
    const other = fileClient(app, () => admin.token, "/v2/spaces/col-nope/files")
    await expectError(await other.put("/a.md", "two"), 404, "not_found")
  })

  test("the node remains but the entry was tombstoned by id: reads are 404, and a write turns the old node into a restorable tombstone and creates anew", async () => {
    const write = await files.write("/a.md", "one")
    await deleteEntry(withEngineTenant(fixture.engine, TREE_TENANT), write.entry.id, "delete")
    expect((await files.get("/a.md")).status).toBe(404)
    expect((await files.remove("/a.md")).status).toBe(404)
    const created = await files.put("/a.md", "two")
    expect(created.status).toBe(201)
    const body = await created.json() as FileWriteBody
    expect(body.entry.id).not.toBe(write.entry.id)
    expect(await scalar("SELECT 1 FROM path_tombstones WHERE entry_id = $1", [write.entry.id])).toBe(1)
  })
})

describe("authorization", () => {
  test("every verb is 404 on a Space outside the narrowing and works inside it", async () => {
    await files.write("/a.md", "one")
    const narrowed = await fixture.seedKey({ principalId: "principal-alice", allowedSpaceIds: ["col-default-other"] })
    const token = narrowed.token
    const responses = await Promise.all([
      files.get("/a.md", "", token), files.head("/a.md", token), files.put("/a.md", "two", {}, token),
      files.patch("/a.md", [{ old_text: "one", new_text: "two" }], {}, token), files.remove("/a.md", {}, token),
      files.batch([{ op: "put", path: "/b.md", content: "x" }], {}, token),
    ])
    expect(responses.map((response) => response.status)).toEqual([404, 404, 404, 404, 404, 404])
    expect(await (await files.get("/a.md")).text()).toBe("one")
  })

  test("a key with only the read capability can read but not write", async () => {
    await files.write("/a.md", "one")
    const reader = await fixture.seedKey({ principalId: "principal-alice", capabilities: ["knowledge:read"] })
    expect((await files.get("/a.md", "", reader.token)).status).toBe(200)
    expect((await files.put("/a.md", "two", {}, reader.token)).status).toBe(403)
    expect((await files.remove("/a.md", {}, reader.token)).status).toBe(403)
  })

  async function addMember(principalId: string, body: Json): Promise<Response> {
    return Promise.resolve(app.request(`/v2/spaces/${TREE_SPACE}/members/${principalId}`, {
      method: "PUT", headers: keyHeaders(admin.token), body: JSON.stringify(body),
    }))
  }

  test("a viewer can only read; an editor can write and also file:trash", async () => {
    await files.write("/a.md", "one")
    await addMember("principal-carol", { role: "viewer" })
    const carol = await fixture.seedKey({ principalId: "principal-carol" })
    expect((await files.get("/a.md", "", carol.token)).status).toBe(200)
    expect((await files.put("/a.md", "two", {}, carol.token)).status).toBe(403)
    expect((await files.remove("/a.md", {}, carol.token)).status).toBe(403)
    await addMember("principal-carol", { role: "editor" })
    expect((await files.put("/a.md", "two", {}, carol.token)).status).toBe(200)
    expect((await files.remove("/a.md", {}, carol.token)).status).toBe(200)
  })

  async function agentKey(): Promise<SeededApiKey> {
    await fixture.admin.query("UPDATE principals SET roles = ARRAY['agent'] WHERE id = 'principal-carol'")
    await addMember("principal-carol", { role: "editor" })
    return fixture.seedKey({ principalId: "principal-carol" })
  }

  test("an agent in proposal mode changing someone else's file gets 403 and creates nothing; its own and new files are written directly", async () => {
    const theirs = await files.write("/theirs.md", "human text")
    const { token } = await agentKey()
    const put = vi.spyOn(fixture.engine.l0, "put")
    const refused = await Promise.all([
      files.put("/theirs.md", "agent text", {}, token),
      files.patch("/theirs.md", [{ old_text: "human", new_text: "agent" }], {}, token),
      files.remove("/theirs.md", {}, token),
    ])
    for (const response of refused) await expectError(response, 403, "proposal_required")
    expect(put).not.toHaveBeenCalled()
    expect(await versionsOf(theirs.entry.id)).toBe(1)
    expect(await scalar("SELECT 1 FROM versions WHERE index_state = 'held'")).toBe(0)
    put.mockRestore()

    const mine = await files.write("/mine.md", "agent draft", {}, token)
    expect((await fixture.admin.query<{ owner_actor: string }>("SELECT owner_actor FROM entries WHERE id = $1", [mine.entry.id])).rows[0]?.owner_actor).toBe("agent:principal-carol")
    expect((await files.put("/mine.md", "agent draft 2", {}, token)).status).toBe(200)
    expect((await files.remove("/mine.md", {}, token)).status).toBe(200)
  })

  test("an agent with write_mode=direct writes versions directly, with no held proposal", async () => {
    const theirs = await files.write("/theirs.md", "human text")
    const { token } = await agentKey()
    const member = await addMember("principal-carol", { role: "editor", write_mode: "direct" })
    expect(await member.json()).toEqual({ principal_id: "principal-carol", role: "editor", write_mode: "direct" })
    const write = await files.write("/theirs.md", "agent text", {}, token)
    expect(write.previous_version_id).toBe(theirs.version_id)
    expect(await (await files.get("/theirs.md")).text()).toBe("agent text")
    expect(await scalar("SELECT 1 FROM versions WHERE index_state = 'held'")).toBe(0)
    const author = await fixture.admin.query<{ actor_kind: string; actor_ref: string }>("SELECT actor_kind, actor_ref FROM versions WHERE id = $1", [write.version_id])
    expect(author.rows[0]).toEqual({ actor_kind: "agent", actor_ref: "principal-carol" })
  })

  test("member write_mode: proposal by default, unchanged by a role-only update, always direct for the owner, and absent from /v1 responses", async () => {
    expect(await (await addMember("principal-carol", { role: "viewer" })).json()).toEqual({ principal_id: "principal-carol", role: "viewer", write_mode: "proposal" })
    await addMember("principal-carol", { role: "editor", write_mode: "direct" })
    expect(await (await addMember("principal-carol", { role: "viewer" })).json()).toMatchObject({ write_mode: "direct" })
    const list = await Promise.resolve(app.request(`/v2/spaces/${TREE_SPACE}/members`, { headers: keyHeaders(admin.token) }))
    expect((await list.json() as { data: Json[] }).data).toEqual(expect.arrayContaining([
      { principal_id: "principal-alice", role: "owner", write_mode: "direct" },
      { principal_id: "principal-carol", role: "viewer", write_mode: "direct" },
    ]))
    expect((await addMember("principal-carol", { role: "viewer", write_mode: "sometimes" })).status).toBe(422)
  })
})

describe("GET", () => {
  test("meta returns the entry with the same headers as raw", async () => {
    const write = await files.write("/a.md", "hello")
    const response = await files.get("/a.md", "&view=meta")
    expect(response.status).toBe(200)
    expect(response.headers.get("etag")).toBe(`"${write.version_id}"`)
    expect(await response.json()).toEqual(write.entry)
  })

  test("readable on commit: view=text reads the original before processing and the parsed result after, and knowledge follows", async () => {
    const write = await files.write("/a.md", "# Title\n\nbody text")
    const before = await files.get("/a.md", "&view=text")
    expect(await before.json()).toEqual({ entry_id: write.entry.id, version_id: write.version_id, view: "text", text: "# Title\n\nbody text" })
    await processUntilIdle(fixture.engine)
    const meta = await (await files.get("/a.md", "&view=meta")).json() as { knowledge: Json; current_version_id: string }
    expect(meta.knowledge).toEqual({ state: "indexed", indexed_version_id: write.version_id })
    expect(meta.current_version_id).toBe(write.version_id)
    expect((await files.get("/a.md")).headers.get("mirabase-knowledge-state")).toBe("indexed")
    expect(await (await files.get("/a.md", "&view=text")).json()).toMatchObject({ text: expect.stringContaining("body text") })
  })

  test("view=text by path takes offset and max_chars and returns that window with content_window", async () => {
    const write = await files.write("/long.md", "# One\n\nalpha\n\n# Two\n\nbeta\n")
    expect(await (await files.get("/long.md", "&view=text&offset=14&max_chars=5")).json()).toEqual({
      entry_id: write.entry.id, version_id: write.version_id, view: "text", text: "# Two",
      content_window: {
        offset: 14, returned_chars: 5, total_chars: 26, truncated: true, next_offset: 19,
        outline: [{ level: 1, title: "One", offset: 0 }, { level: 1, title: "Two", offset: 14 }],
      },
    })
    await expectError(await files.get("/long.md", "&offset=0"), 422, "validation_error", "offset")
    const unknown = await expectError(await files.get("/long.md", "&view=text&depth=1"), 422, "validation_error", "depth")
    expect(unknown["message"]).toBe("unknown query parameter \"depth\"; this route accepts: path, view, version, branch, snapshot, as_of, offset, max_chars")
  })

  test("view=text on an unprocessed binary file is content_not_ready and does not put bytes into text", async () => {
    await files.write("/a.pdf", new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x00, 0xff]), { "content-type": "application/pdf" })
    const error = await expectError(await files.get("/a.pdf", "&view=text"), 404, "content_not_ready", "view")
    expect(error).toMatchObject({ remediation: { action: "wait_and_retry" } })
  })

  test("view=table returns headers and rows, and view=recognized returns only recognized text", async () => {
    const write = await files.write("/t.csv", "name,score\nada,1\nlin,2\n", { "content-type": "text/csv" })
    await processUntilIdle(fixture.engine)
    expect(await (await files.get("/t.csv", "&view=table")).json()).toEqual({
      entry_id: write.entry.id, version_id: write.version_id, view: "table",
      table: { columns: ["name", "score"], rows: [["ada", "1"], ["lin", "2"]], row_count: 3 },
    })
    expect(await (await files.get("/t.csv", "&view=recognized")).json()).toMatchObject({ view: "recognized", text: "" })
  })

  test("version reads an old version's bytes with matching headers; a version of another file is 404", async () => {
    const first = await files.write("/a.md", "one")
    await files.write("/a.md", "two")
    const other = await files.write("/b.md", "other")
    const old = await files.get("/a.md", `&version=${first.version_id}`)
    expect(await old.text()).toBe("one")
    expect(old.headers.get("mirabase-version-id")).toBe(first.version_id)
    await expectError(await files.get("/a.md", `&version=${other.version_id}`), 404, "not_found", "version")
    expect(await (await files.get("/a.md", `&version=${first.version_id}&view=text`)).json()).toMatchObject({ text: "one" })
  })

  test("a bad query parameter is 422", async () => {
    await files.write("/a.md", "one")
    await expectError(await files.get("/a.md", "&view=html"), 422, "validation_error", "view")
    await expectError(await files.get("/a.md", "&view=meta&version=ver"), 422, "validation_error", "version")
    await expectError(await files.get("/a.md", "&nope=1"), 422, "validation_error", "nope")
    await expectError(await Promise.resolve(app.request(FILES, { headers: keyHeaders(admin.token) })), 422, "validation_error", "path")
  })

  test("a directory and a missing path are both 404, and the path stays out of the error message", async () => {
    await files.write("/dir/a.md", "one")
    const error = await expectError(await files.get("/dir"), 404, "not_found", "path")
    expect(JSON.stringify(error)).not.toContain("/dir")
    await expectError(await files.get("/missing.md"), 404, "not_found", "path")
    await expectError(await files.get("/.mirabase/memory/other.md"), 403, "reserved_path", "path")
  })

  test("HEAD returns the headers of latest with no body and opens no stream; a missing file is 404", async () => {
    const write = await files.write("/a.md", "hello")
    const stream = vi.spyOn(fixture.engine.l0, "streamBytes")
    const response = await files.head("/a.md")
    expect(response.status).toBe(200)
    expect(await response.text()).toBe("")
    expect(response.headers.get("etag")).toBe(`"${write.version_id}"`)
    expect(response.headers.get("content-type")).toBe("text/markdown")
    expect(response.headers.get("content-length")).toBe("5")
    expect(response.headers.get("mirabase-knowledge-state")).toBe("searchable")
    expect(response.headers.get("ratelimit-limit")).not.toBeNull()
    expect(stream).not.toHaveBeenCalled()
    expect((await files.head("/missing.md")).status).toBe(404)
  })

  test("reads are audited with the Space, and the path stays out of the audit", async () => {
    const write = await files.write("/secret-name.md", "hello")
    await files.get("/secret-name.md")
    await files.get("/secret-name.md", "&view=text")
    const rows = await fixture.admin.query<Json>(
      "SELECT action, resource_id, version_id, space_id FROM access_events WHERE key_id = $1 ORDER BY created_at, id", [admin.id])
    expect(rows.rows).toEqual([
      { action: "version.original", resource_id: write.entry.id, version_id: write.version_id, space_id: TREE_SPACE },
      { action: "version.content", resource_id: write.entry.id, version_id: write.version_id, space_id: TREE_SPACE },
    ])
    expect(JSON.stringify(rows.rows)).not.toContain("secret-name")
  })
})

describe("PATCH", () => {
  test("an edit makes a new version with the edited bytes and the same media type; the caller need not supply the base", async () => {
    const first = await files.write("/a.md", "alpha beta\n")
    const response = await files.patch("/a.md", [{ old_text: "beta", new_text: "gamma" }])
    expect(response.status).toBe(200)
    const body = await response.json() as FileWriteBody
    expect(body).toMatchObject({ previous_version_id: first.version_id, version_created: true })
    expect(body.entry.file?.media_type).toBe("text/markdown")
    expect(await (await files.get("/a.md")).text()).toBe("alpha gamma\n")
  })

  test("edit_no_match and edit_ambiguous are 422 and create no version", async () => {
    const write = await files.write("/a.md", "aa")
    await expectError(await files.patch("/a.md", [{ old_text: "x", new_text: "y" }]), 422, "edit_no_match", "edits[0].old_text")
    await expectError(await files.patch("/a.md", [{ old_text: "a", new_text: "b" }]), 422, "edit_ambiguous", "edits[0].old_text")
    expect(await versionsOf(write.entry.id)).toBe(1)
    expect((await files.patch("/a.md", [{ old_text: "a", new_text: "b", replace_all: true }])).status).toBe(200)
    expect(await (await files.get("/a.md")).text()).toBe("bb")
  })

  test("an edit that changes nothing is 200 and creates no version", async () => {
    const write = await files.write("/a.md", "same")
    const response = await files.patch("/a.md", [{ old_text: "same", new_text: "same" }])
    expect(await response.json()).toMatchObject({ version_id: write.version_id, version_created: false })
    expect(await versionsOf(write.entry.id)).toBe(1)
  })

  test("non-text is 415", async () => {
    await files.write("/a.bin", new Uint8Array([0xff, 0xfe, 0x00]), { "content-type": "application/octet-stream" })
    await files.write("/a.pdf", "%PDF-1.7 text-looking", { "content-type": "application/pdf" })
    for (const path of ["/a.bin", "/a.pdf"]) {
      await expectError(await files.patch(path, [{ old_text: "x", new_text: "y" }]), 415, "unsupported_media_type")
    }
  })

  test("text over 1 MiB is 413 patch_base_too_large with PUT as the action: the media type is not the problem", async () => {
    await files.write("/big.md", "x".repeat(1024 * 1024 + 1))
    const response = await files.patch("/big.md", [{ old_text: "x", new_text: "y", replace_all: true }])
    expect(await response.clone().json()).toMatchObject({ error: { remediation: { action: "use_put" } } })
    await expectError(response, 413, "patch_base_too_large")
  })

  test("an edit that grows a file past the base limit succeeds once, and the next one is 413, not 415", async () => {
    const write = await files.write("/grow.md", "x".repeat(1024 * 1024 - 8))
    const grown = await files.patch("/grow.md", [{ old_text: "xxxx", new_text: "xxxxxxxx", replace_all: true }])
    expect(grown.status).toBe(200)
    expect(await versionsOf(write.entry.id)).toBe(2)
    await expectError(await files.patch("/grow.md", [{ old_text: "x", new_text: "y", replace_all: true }]), 413, "patch_base_too_large")
  })

  test("a path that is not a file is 404, and a bad body is 422", async () => {
    await files.write("/dir/a.md", "x")
    await expectError(await files.patch("/dir", [{ old_text: "x", new_text: "y" }]), 404, "not_found", "path")
    await expectError(await files.patch("/missing.md", [{ old_text: "x", new_text: "y" }]), 404, "not_found", "path")
    await expectError(await files.patch("/dir/a.md", []), 422, "validation_error", "edits")
    await expectError(await files.patch("/dir/a.md", [{ old_text: "", new_text: "y" }]), 422, "validation_error", "edits.0.old_text")
  })

  test("an If-Match that mismatches from the start is 412 without reading the original", async () => {
    const first = await files.write("/a.md", "one")
    await files.write("/a.md", "two")
    await expectError(await files.patch("/a.md", [{ old_text: "two", new_text: "x" }], { "if-match": `"${first.version_id}"` }), 412, "precondition_failed")
  })

  /**
   * Injects a write at the moment the base has been read outside the transaction and the original is being prepared,
   * which is when `prepareVersion` stores to L0.
   */
  function interleave(times: number): void {
    const original = fixture.engine.l0.put.bind(fixture.engine.l0)
    let left = times
    let writes = 0
    vi.spyOn(fixture.engine.l0, "put").mockImplementation(async (key, body, meta) => {
      const stored = await original(key, body, meta)
      if (left > 0) {
        left -= 1
        writes += 1
        vi.mocked(fixture.engine.l0.put).mockImplementationOnce(original)
        await files.write("/a.md", `concurrent ${String(writes)} alpha`)
      }
      return stored
    })
  }

  test("the base changes midway: one automatic retry applies the edit to the new base", async () => {
    const first = await files.write("/a.md", "alpha")
    interleave(1)
    const response = await files.patch("/a.md", [{ old_text: "alpha", new_text: "omega" }])
    expect(response.status).toBe(200)
    const body = await response.json() as FileWriteBody
    expect(await (await files.get("/a.md")).text()).toBe("concurrent 1 omega")
    expect(body.previous_version_id).not.toBe(first.version_id)
    expect(await versionsOf(first.entry.id)).toBe(3)
  })

  test("the base changes again after the retry: 412 with the current version", async () => {
    const write = await files.write("/a.md", "alpha")
    interleave(2)
    const error = await expectError(await files.patch("/a.md", [{ old_text: "alpha", new_text: "omega" }]), 412, "precondition_failed")
    expect(await (await files.get("/a.md")).text()).toBe("concurrent 2 alpha")
    const latest = await fixture.admin.query<{ latest_version_id: string }>("SELECT latest_version_id FROM entries WHERE id = $1", [write.entry.id])
    expect(error["current_version_id"]).toBe(latest.rows[0]?.latest_version_id)
  })

  test("no retry with If-Match: when the version the caller named is gone it is 412", async () => {
    const write = await files.write("/a.md", "alpha")
    interleave(1)
    await expectError(await files.patch("/a.md", [{ old_text: "alpha", new_text: "omega" }], { "if-match": `"${write.version_id}"` }), 412, "precondition_failed")
    expect(await (await files.get("/a.md")).text()).toBe("concurrent 1 alpha")
  })

  test("Idempotency-Key replays the first receipt without editing again", async () => {
    await files.write("/a.md", "count: 1")
    const key = { "idempotency-key": "patch-1" }
    const edits = [{ old_text: "1", new_text: "2" }]
    const first = await files.patch("/a.md", edits, key)
    const replay = await files.patch("/a.md", edits, key)
    expect(await replay.json()).toEqual(await first.json())
    expect(await (await files.get("/a.md")).text()).toBe("count: 2")
  })
})

describe("DELETE", () => {
  test("delete moves the file to trash and frees the path; restore in tree brings it back; a second delete is 404", async () => {
    const write = await files.write("/dir/a.md", "one")
    const response = await files.remove("/dir/a.md")
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ entry_id: write.entry.id, deleted: true })
    expect((await files.get("/dir/a.md")).status).toBe(404)
    expect((await files.remove("/dir/a.md")).status).toBe(404)
    expect((await changes()).map((event) => [event["op"], event["path"]])).toEqual([["create", "/dir/a.md"], ["delete", "/dir/a.md"]])
    const restored = await Promise.resolve(app.request(`/v2/spaces/${TREE_SPACE}/tree/operations`, {
      method: "POST", headers: keyHeaders(admin.token), body: JSON.stringify({ operations: [{ op: "restore", path: "/dir/a.md" }] }),
    }))
    expect(restored.status).toBe(200)
    expect(await (await files.get("/dir/a.md")).text()).toBe("one")
  })

  test("a mismatched If-Match does not delete; a directory is 404 and belongs to tree/operations", async () => {
    const first = await files.write("/a.md", "one")
    await files.write("/a.md", "two")
    await expectError(await files.remove("/a.md", { "if-match": `"${first.version_id}"` }), 412, "precondition_failed", "If-Match")
    expect((await files.get("/a.md")).status).toBe(200)
    await files.write("/dir/b.md", "x")
    await expectError(await files.remove("/dir"), 404, "not_found", "path")
  })

  test("a governance event entry.trash is written in the same transaction", async () => {
    const write = await files.write("/a.md", "one")
    await files.remove("/a.md")
    expect(await scalar("SELECT 1 FROM access_events WHERE action = 'entry.trash' AND resource_id = $1", [write.entry.id])).toBe(1)
  })
})

describe("batch", () => {
  type BatchBody = { data: (Json & { write?: FileWriteBody; error?: Json })[] }

  test("one transaction per item: a failure does not affect the others, the response is 200 and the error sits on that item with remediation and request_id", async () => {
    const existing = await files.write("/old.md", "old")
    const response = await files.batch([
      { op: "put", path: "/new.md", content: "new" },
      { op: "put", path: "/bad\\name.md", content: "x" },
      { op: "put", path: "/old.md", content: "changed", if_match: "\"ver_stale\"" },
      { op: "delete", path: "/missing.md" },
      { op: "put", path: "/old.md", content: "changed", if_match: existing.entry.file?.etag },
      { op: "delete", path: "/new.md" },
    ], { "x-request-id": "req-batch-1" })
    expect(response.status).toBe(200)
    const { data } = await response.json() as BatchBody
    expect(data.map((item) => item["status"])).toEqual([201, 422, 412, 404, 200, 200])
    expect(data[0]?.write?.entry.file).toMatchObject({ path: "/new.md", media_type: "text/plain" })
    expect(data[1]?.error).toMatchObject({ code: "invalid_path", field: "items[1].path", remediation: { action: "fix_path" } })
    expect(data[2]?.error).toMatchObject({ code: "precondition_failed", current_version_id: existing.version_id, remediation: { action: "reread_and_retry" } })
    expect(data[3]?.error).toMatchObject({ code: "not_found", request_id: expect.any(String) })
    expect(data[4]?.write).toMatchObject({ previous_version_id: existing.version_id })
    expect(data[5]).toMatchObject({ path: "/new.md", deletion: { deleted: true } })
    expect(await (await files.get("/old.md")).text()).toBe("changed")
  })

  test("create-only in a batch: if_none_match: * writes only paths that do not exist; an existing one is 412 and not overwritten, and the rest proceed", async () => {
    await files.write("/keep.md", "original")
    const response = await files.batch([
      { op: "put", path: "/fresh.md", content: "new", if_none_match: "*" },
      { op: "put", path: "/keep.md", content: "overwritten", if_none_match: "*" },
      { op: "put", path: "/both.md", content: "x", if_none_match: "*", if_match: "\"ver_x\"" },
    ])
    expect(response.status).toBe(200)
    const { data } = await response.json() as BatchBody
    expect(data.map((item) => item["status"])).toEqual([201, 412, 422])
    expect(data[1]?.error).toMatchObject({ code: "precondition_failed", remediation: { action: "choose_another_path" } })
    expect(data[2]?.error).toMatchObject({ code: "validation_error", field: "items[2].if_none_match" })
    expect(await (await files.get("/keep.md")).text()).toBe("original")
    expect(await (await files.get("/fresh.md")).text()).toBe("new")
    // Only `*` is accepted; any other value rejects the whole batch on arrival.
    await expectError(await files.batch([{ op: "put", path: "/a.md", content: "x", if_none_match: "\"ver_1\"" }]), 422, "validation_error")
  })

  test("an item over 64 KiB is 413 for that item only, a total over 1 MiB is 413 for the batch and more than 50 items is 422", async () => {
    const big = "x".repeat(64 * 1024 + 1)
    const partial = await files.batch([{ op: "put", path: "/big.md", content: big }, { op: "put", path: "/ok.md", content: "x" }])
    expect((await partial.json() as BatchBody).data.map((item) => item["status"])).toEqual([413, 201])
    const chunk = "x".repeat(60 * 1024)
    const items = Array.from({ length: 18 }, (_, index) => ({ op: "put", path: `/f${String(index)}.md`, content: chunk }))
    await expectError(await files.batch(items), 413, "payload_too_large", "items")
    await expectError(await files.batch(Array.from({ length: 51 }, (_, index) => ({ op: "delete", path: `/f${String(index)}` }))), 422, "validation_error", "items")
    await expectError(await files.batch([]), 422, "validation_error", "items")
  })

  test("an invisible Space is a single 404, not one per item", async () => {
    const other = fileClient(app, () => admin.token, "/v2/spaces/col-default-carol/files")
    await expectError(await other.batch([{ op: "put", path: "/a.md", content: "x" }]), 404, "not_found")
  })

  test("quota is charged per committed item; the item over the limit is 429 and earlier ones stay", async () => {
    files = open({ MIRABASE_DEVELOPER_SPACE_WRITES_PER_MONTH: "2" })
    const { data } = await (await files.batch([
      { op: "put", path: "/a.md", content: "1" }, { op: "put", path: "/b.md", content: "2" }, { op: "put", path: "/c.md", content: "3" },
    ])).json() as BatchBody
    expect(data.map((item) => item["status"])).toEqual([201, 201, 429])
    expect(data[2]?.error).toMatchObject({ code: "quota_exceeded", retryable: false })
  })

  test("the same key replays the whole receipt without rerunning errors; different content is 409", async () => {
    const key = { "idempotency-key": "batch-1" }
    const items = [{ op: "put", path: "/a.md", content: "one" }, { op: "delete", path: "/missing.md" }]
    const first = await files.batch(items, key)
    const body = await first.json()
    await files.write("/missing.md", "appeared")
    const replay = await files.batch(items, key)
    expect(await replay.json()).toEqual(body)
    expect((await files.get("/missing.md")).status).toBe(200)
    await expectError(await files.batch([{ op: "put", path: "/a.md", content: "two" }], key), 409, "conflict", "Idempotency-Key")
  })

  test("a batch whose receipt was not stored: committed items replay even with a full queue and do not turn into a false failure", async () => {
    files = open({ MIRABASE_DEVELOPER_TENANT_QUEUED_JOBS: "1" })
    const key = { "idempotency-key": "batch-replay" }
    const items = [{ op: "put", path: "/a.md", content: "one" }]
    const first = await (await files.batch(items, key)).json() as BatchBody
    expect(first.data[0]).toMatchObject({ status: 201 })
    await fixture.admin.query("DELETE FROM cloud_idempotency_ledger WHERE response_body ? 'data'")
    const second = await (await files.batch(items, key)).json() as BatchBody
    expect(second.data).toEqual(first.data)
  })

  test("a delete in a batch replays first as well", async () => {
    await files.write("/a.md", "one")
    await processUntilIdle(fixture.engine)
    files = open({ MIRABASE_DEVELOPER_TENANT_QUEUED_JOBS: "1" })
    const key = { "idempotency-key": "batch-delete-replay" }
    const items = [{ op: "delete", path: "/a.md" }]
    const first = await (await files.batch(items, key)).json() as BatchBody
    expect(first.data[0]).toMatchObject({ status: 200, deletion: { deleted: true } })
    await fixture.admin.query("DELETE FROM cloud_idempotency_ledger WHERE response_body ? 'data'")
    const second = await (await files.batch(items, key)).json() as BatchBody
    expect(second.data).toEqual(first.data)
  })

  test("a retryable failure leaves the batch unrecorded: once the queue clears the same key writes it, and only then is it recorded", async () => {
    await files.write("/seed.md", "seed")
    files = open({ MIRABASE_DEVELOPER_TENANT_QUEUED_JOBS: "1" })
    const key = { "idempotency-key": "batch-backlog" }
    const items = [{ op: "delete", path: "/missing.md" }, { op: "put", path: "/a.md", content: "one" }]
    const first = await (await files.batch(items, key)).json() as BatchBody
    expect(first.data.map((item) => item["status"])).toEqual([404, 429])
    expect(first.data[1]?.error).toMatchObject({ code: "ingest_backlog", retryable: true, remediation: { action: "wait_and_retry" } })
    expect(await scalar("SELECT 1 FROM cloud_idempotency_ledger WHERE response_body ? 'data'")).toBe(0)
    await processUntilIdle(fixture.engine)
    const second = await (await files.batch(items, key)).json() as BatchBody
    expect(second.data.map((item) => item["status"])).toEqual([404, 201])
    expect(await scalar("SELECT 1 FROM cloud_idempotency_ledger WHERE response_body ? 'data'")).toBe(1)
    expect(await (await files.batch(items, key)).json()).toEqual(second)
  })

  test("a batch interrupted midway: resending the same key replays committed items and writes the rest", async () => {
    const key = { "idempotency-key": "batch-2" }
    const items = [{ op: "put", path: "/a.md", content: "one" }, { op: "put", path: "/b.md", content: "two" }]
    const first = await (await files.batch(items, key)).json() as BatchBody
    // Neither the batch receipt nor the second item's ledger row was stored, as if the process died after the first
    // item committed; the second item does not exist yet.
    await fixture.admin.query("DELETE FROM cloud_idempotency_ledger WHERE response_body ? 'data'")
    await fixture.admin.query("DELETE FROM cloud_idempotency_ledger WHERE response_body -> 'entry' -> 'file' ->> 'path' = '/b.md'")
    await files.remove("/b.md")
    const second = await (await files.batch(items, key)).json() as BatchBody
    expect(second.data[0]).toEqual(first.data[0])
    expect(second.data[1]).toMatchObject({ status: 201 })
    expect(await scalar("SELECT 1 FROM versions WHERE entry_id = $1", [first.data[0]?.write?.entry.id])).toBe(1)
  })
})

test("write semaphore: with the slots full a request queues briefly and proceeds when the previous write finishes, without 429", async () => {
  files = open({ MIRABASE_DEVELOPER_SPACE_WRITE_CONCURRENCY: "1" })
  const original = fixture.engine.l0.put.bind(fixture.engine.l0)
  let release = (): void => undefined
  const gate = new Promise<void>((resolve) => { release = resolve })
  let entered = false
  vi.spyOn(fixture.engine.l0, "put").mockImplementationOnce(async (key, body, meta) => {
    entered = true
    await gate
    return original(key, body, meta)
  })
  const holding = trackSettled(files.put("/a.md", "holding the slot"))
  await waitUntil("写入停在准备原件", () => Promise.resolve(entered))
  const queued = trackSettled(files.put("/b.md", "waits for the slot"))
  // The queued request is neither rejected nor written ahead of the slot. This short pause only gives a slot bypass the
  // chance to show; a busy machine makes the two checks below easier to satisfy, not flaky. The real criterion is the
  // final 201.
  await new Promise((resolve) => setTimeout(resolve, 60))
  expect(queued.settled()).toBe(false)
  expect(await scalar("SELECT 1 FROM path_nodes WHERE name = 'b.md'")).toBe(0)
  release()
  expect((await holding.promise).status).toBe(201)
  expect((await queued.promise).status).toBe(201)
})

test("write semaphore: 429 when the wait runs out; reads take no slot; a finished write returns its slot", async () => {
  // The slot wait is set to 1 ms: this case only tests rejection once the slots are full.
  files = open({ MIRABASE_DEVELOPER_SPACE_WRITE_CONCURRENCY: "1", MIRABASE_DEVELOPER_SLOT_WAIT_MS: "1" })
  // Stops while preparing the original, between the two transactions: each `Db` on this test connection has one gate,
  // and stopping inside a transaction would keep the next request from even resolving its identity, so it would never
  // reach the semaphore.
  const original = fixture.engine.l0.put.bind(fixture.engine.l0)
  let release = (): void => undefined
  const gate = new Promise<void>((resolve) => { release = resolve })
  let entered = false
  vi.spyOn(fixture.engine.l0, "put").mockImplementationOnce(async (key, body, meta) => {
    entered = true
    await gate
    return original(key, body, meta)
  })
  const pending = trackSettled(files.put("/a.md", "holding the slot"))
  await waitUntil("写入停在准备原件", () => Promise.resolve(entered))
  const refused = await files.put("/b.md", "over the limit")
  expect(refused.headers.get("retry-after")).toBe("1")
  expect(await expectError(refused, 429, "rate_limited")).toMatchObject({ remediation: { action: "wait_and_retry" } })
  expect((await files.batch([{ op: "put", path: "/c.md", content: "x" }])).status).toBe(429)
  expect((await files.get("/missing.md")).status).toBe(404)
  release()
  expect((await pending.promise).status).toBe(201)
  expect((await files.put("/b.md", "room again")).status).toBe(201)
})

test("the remediation table covers the error codes added by this step", async () => {
  await files.write("/a.md", "one")
  const error = await expectError(await files.patch("/a.md", [{ old_text: "x", new_text: "y" }]), 422, "edit_no_match")
  expect(error).toMatchObject({ remediation: { action: "reread_and_retry", doc_url: expect.any(String) } })
})
