import { createHash } from "node:crypto"

import { afterEach, beforeEach, expect, test } from "vitest"

import { createMemoryObjectStore, type MemoryObjectStore } from "../object-store/index.js"
import { MULTIPART_THRESHOLD_BYTES } from "../object-store/validation.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV, fileUrl, type Json } from "./file-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"

// Response headers of writes must be consistent: every response that writes a version carries the new version's `ETag`,
// including revert by id and upload completion, and every 202 carries `Location`, including one that became a proposal.

const SPACE = `/v2/spaces/${TREE_SPACE}`

let fixture: ApiKeyFixture
let objectStore: MemoryObjectStore
let app: ApiKeyFixture["app"]
let admin: SeededApiKey

beforeEach(async () => {
  objectStore = createMemoryObjectStore()
  fixture = await createApiKeyFixture({ engineEnv: FILE_ENV, objectStore })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  admin = await fixture.seedKey({ principalId: "principal-alice" })
  app = fixture.appWithEnv(FILE_ENV)
})

afterEach(async () => {
  await fixture.close()
})

function send(method: string, path: string, body?: unknown, headers: Readonly<Record<string, string>> = {}, token = admin.token): Promise<Response> {
  return Promise.resolve(app.request(path, {
    method, headers: keyHeaders(token, headers), ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }))
}

function put(path: string, body: string, headers: Readonly<Record<string, string>> = {}, token = admin.token): Promise<Response> {
  return Promise.resolve(app.request(fileUrl(path), {
    method: "PUT", headers: keyHeaders(token, { "content-type": "text/markdown", ...headers }), body,
  }))
}

type Write = { readonly entry: { readonly id: string }; readonly version_id: string }

test("a revert by id returns the new version's ETag, usable in the next If-Match", async () => {
  const first = await (await put("/doc.md", "第一版\n")).json() as Write
  await put("/doc.md", "第二版\n")
  const reverted = await send("POST", `/v2/entries/${first.entry.id}/revert`, { version_id: first.version_id })
  expect(reverted.status, await reverted.clone().text()).toBe(200)
  const entry = await reverted.json() as { latest_version_id: string }
  expect(reverted.headers.get("etag")).toBe(`"${entry.latest_version_id}"`)
  // The ETag serves as the precondition for the next write without a read.
  const next = await put("/doc.md", "第四版\n", { "if-match": reverted.headers.get("etag") ?? "" })
  expect(next.status, await next.clone().text()).toBe(200)
})

test("upload completion returns the ETag of the version it wrote", async () => {
  const size = MULTIPART_THRESHOLD_BYTES + 10
  const bytes = Buffer.alloc(size, 7)
  const created = await send("POST", `${SPACE}/uploads`, {
    path: "/video/a.pdf", size, media_type: "application/pdf", checksum_sha256: createHash("sha256").update(bytes).digest("base64"),
  })
  expect(created.status, await created.clone().text()).toBe(201)
  const upload = await created.json() as { id: string; part_size: number }
  const row = (await fixture.admin.query<{ multipart_upload_id: string }>("SELECT multipart_upload_id FROM upload_ledger WHERE id = $1", [upload.id])).rows[0]
  if (row === undefined) throw new Error("no ledger row")
  const parts: Json[] = []
  for (let index = 0; index * upload.part_size < bytes.byteLength; index += 1) {
    const slice = bytes.subarray(index * upload.part_size, (index + 1) * upload.part_size)
    const { eTag } = await objectStore.putMultipartPart({ multipartUploadId: row.multipart_upload_id, partNumber: index + 1, bytes: slice })
    parts.push({ part_number: index + 1, etag: eTag })
  }
  const done = await send("POST", `/v2/uploads/${upload.id}/complete`, { parts })
  expect(done.status, await done.clone().text()).toBe(200)
  const write = await done.json() as Write
  expect(done.headers.get("etag")).toBe(`"${write.version_id}"`)
  // Completing a finished upload again replays the same receipt with the same ETag.
  const replay = await send("POST", `/v2/uploads/${upload.id}/complete`, { parts })
  expect(replay.headers.get("etag")).toBe(`"${write.version_id}"`)
})

test("a 202 that became a proposal carries Location pointing to the proposal", async () => {
  await put("/shared.md", "所有者写的\n")
  await fixture.admin.query(
    "UPDATE principals SET roles = ARRAY['agent'], capabilities = ARRAY['knowledge:read', 'knowledge:write'] WHERE id = 'principal-agent'",
  )
  expect((await send("PUT", `${SPACE}/members/principal-agent`, { role: "editor" })).status).toBe(200)
  const agent = await fixture.seedKey({ principalId: "principal-agent", capabilities: ["knowledge:read", "knowledge:write"] })
  const proposed = await put("/shared.md", "Agent 想改\n", { prefer: "handling=proposal" }, agent.token)
  expect(proposed.status, await proposed.clone().text()).toBe(202)
  const receipt = await proposed.json() as { proposal_id: string }
  expect(proposed.headers.get("location")).toBe(`/v2/proposals/${receipt.proposal_id}`)
  expect(proposed.headers.get("preference-applied")).toBe("handling=proposal")
  // The location is readable: the proposal's author can see it.
  const read = await app.request(proposed.headers.get("location") ?? "", { headers: keyHeaders(agent.token) })
  expect(read.status, await read.clone().text()).toBe(200)
  // A direct write does not return Location.
  expect((await put("/own.md", "自己的\n", {}, agent.token)).headers.get("location")).toBeNull()
})
