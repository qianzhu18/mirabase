import { afterEach, beforeEach, expect, test } from "vitest"

import { processUntilIdle } from "../ingest.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { errorOf, FILE_ENV, FILES, fileClient, type FileClient, type Json } from "./file-test-support.js"
import { TREE_SPACE, TREE_TENANT } from "./tree-test-support.js"

// `/.mirabase/memory/MEMORY.md` is a deterministic virtual view.

const MEMORY_FILE = "/.mirabase/memory/MEMORY.md"
const OTHER_SPACE = "col-memory-file-other"

let fixture: ApiKeyFixture
let app: ApiKeyFixture["app"]
let admin: SeededApiKey
let files: FileClient

beforeEach(async () => {
  fixture = await createApiKeyFixture({ engineEnv: FILE_ENV })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  await fixture.admin.query(
    "INSERT INTO collections (id, tenant, name, owner_principal_id) VALUES ($1, $2, 'Other', 'principal-alice')",
    [OTHER_SPACE, TREE_TENANT],
  )
  admin = await fixture.seedKey({ principalId: "principal-alice" })
  app = fixture.appWithEnv(FILE_ENV)
  files = fileClient(app, () => admin.token)
})

afterEach(async () => {
  await fixture.close()
})

async function remember(text: string, kind = "decision", spaceId = TREE_SPACE): Promise<string> {
  const response = await app.request("/v2/memories", {
    method: "POST", headers: keyHeaders(admin.token), body: JSON.stringify({ scope: "project", space_id: spaceId, kind, text }),
  })
  expect(response.status, await response.clone().text()).toBe(201)
  await processUntilIdle(fixture.engine)
  return (await response.json() as { id: string }).id
}

async function expectVirtual(response: Response): Promise<void> {
  const text = await response.clone().text()
  expect(response.status, text).toBe(405)
  expect(response.headers.get("allow")).toBe("GET, HEAD")
  const error = await errorOf(response)
  expect(error).toMatchObject({ code: "virtual_file", field: "path", retryable: false })
  expect((error["remediation"] as Json)["action"]).toBe("use_memories_api")
}

test("the same input gives the same bytes and the ETag is the content hash; bytes change only when memory changes", async () => {
  await remember("周三发布")
  await remember("用中文回答", "preference")
  const first = await files.get(MEMORY_FILE)
  expect(first.status).toBe(200)
  expect(first.headers.get("content-type")).toBe("text/markdown; charset=utf-8")
  expect(first.headers.get("mirabase-entry-id")).toBeNull()
  const body = await first.text()
  expect(body).toBe("# Memory\n\n## Project\n\n- (preference) 用中文回答\n- (decision) 周三发布\n")
  const again = await files.get(MEMORY_FILE)
  expect(await again.text()).toBe(body)
  const etag = first.headers.get("etag")
  expect(etag).toMatch(/^"mf1\.[0-9a-f]{64}"$/u)
  expect(again.headers.get("etag")).toBe(etag)

  await remember("还要回滚手册")
  const changed = await files.get(MEMORY_FILE)
  expect(changed.headers.get("etag")).not.toBe(etag)
  expect(await changed.text()).toContain("还要回滚手册")
})

test("If-None-Match returns 304 without content and HEAD returns only headers", async () => {
  await remember("周三发布")
  const first = await files.get(MEMORY_FILE)
  const etag = first.headers.get("etag") ?? ""
  const body = await first.text()
  const url = `${FILES}?path=${encodeURIComponent(MEMORY_FILE)}`
  const cached = await app.request(url, { headers: keyHeaders(admin.token, { "if-none-match": etag }) })
  expect(cached.status).toBe(304)
  expect(cached.headers.get("etag")).toBe(etag)
  expect(await cached.text()).toBe("")
  const missed = await app.request(url, { headers: keyHeaders(admin.token, { "if-none-match": "\"other\"" }) })
  expect(missed.status).toBe(200)

  const head = await files.head(MEMORY_FILE)
  expect(head.status).toBe(200)
  expect(head.headers.get("etag")).toBe(etag)
  expect(head.headers.get("content-length")).toBe(String(Buffer.byteLength(body, "utf8")))
})

test("case and full-width variants reach the same file; only view=raw exists and there are no versions", async () => {
  expect((await files.get("/.MIRABASE/memory/memory.md")).status).toBe(200)
  expect(((await errorOf(await files.get(MEMORY_FILE, "&view=text")))["code"])).toBe("view_not_available")
  expect(((await errorOf(await files.get(MEMORY_FILE, "&version=ver_1")))["code"])).toBe("validation_error")
  expect((await files.get(MEMORY_FILE, "&view=raw")).status).toBe(200)
})

test("covers only this Space: project memory from other Spaces is excluded", async () => {
  await remember("这一个 Space 的")
  await remember("别的 Space 的", "decision", OTHER_SPACE)
  const body = await (await files.get(MEMORY_FILE)).text()
  expect(body).toContain("这一个 Space 的")
  expect(body).not.toContain("别的 Space 的")
})

test("returns 404 for an invisible Space and for a key narrowed elsewhere", async () => {
  await remember("周三发布")
  const narrowed = await fixture.seedKey({ principalId: "principal-alice", allowedSpaceIds: [OTHER_SPACE] })
  expect((await files.get(MEMORY_FILE, "", narrowed.token)).status).toBe(404)
  await fixture.admin.query("UPDATE principals SET capabilities = ARRAY['knowledge:read'] WHERE id = 'principal-carol'")
  const stranger = await fixture.seedKey({ principalId: "principal-carol", capabilities: ["knowledge:read"] })
  expect((await files.get(MEMORY_FILE, "", stranger.token)).status).toBe(404)
})

test("every write returns 405 virtual_file: PUT, PATCH, DELETE, tree, uploads", async () => {
  await expectVirtual(await files.put(MEMORY_FILE, "我来改"))
  await expectVirtual(await files.patch(MEMORY_FILE, [{ old_text: "a", new_text: "b" }]))
  await expectVirtual(await files.remove(MEMORY_FILE))
  const tree = await app.request(`/v2/spaces/${TREE_SPACE}/tree/operations`, {
    method: "POST", headers: keyHeaders(admin.token),
    body: JSON.stringify({ operations: [{ op: "delete", path: MEMORY_FILE, recursive: false }] }),
  })
  expect(tree.status).toBe(405)
  const batch = await files.batch([{ op: "put", path: MEMORY_FILE, content: "我来改" }])
  expect(batch.status).toBe(200)
  const item = (await batch.json() as { data: readonly { status: number; error: Json }[] }).data[0]
  expect(item?.status).toBe(405)
  expect(item?.error["code"]).toBe("virtual_file")
})

test("a corrected statement leaves the view and returns after undo, restoring the original bytes", async () => {
  const id = await remember("周三发布")
  const before = await (await files.get(MEMORY_FILE)).text()
  const corrected = await app.request(`/v2/memories/${id}/correct`, {
    method: "POST", headers: keyHeaders(admin.token), body: JSON.stringify({ text: "周四发布" }),
  })
  const { id: replacement } = await corrected.json() as { id: string }
  await processUntilIdle(fixture.engine)
  const changed = await (await files.get(MEMORY_FILE)).text()
  expect(changed).toContain("周四发布")
  expect(changed).not.toContain("周三发布")
  const undone = await app.request(`/v2/memories/${replacement}/undo`, { method: "POST", headers: keyHeaders(admin.token) })
  expect(undone.status).toBe(200)
  await processUntilIdle(fixture.engine)
  expect(await (await files.get(MEMORY_FILE)).text()).toBe(before)
})

test("sibling paths remain reserved paths; the virtual file is not a node", async () => {
  expect(((await errorOf(await files.put("/.mirabase/memory/other.md", "x")))["code"])).toBe("reserved_path")
  const tree = await app.request(`/v2/spaces/${TREE_SPACE}/tree?path=/`, { headers: keyHeaders(admin.token) })
  expect(await tree.text()).not.toContain("MEMORY.md")
})
