import { afterEach, beforeEach, expect, test, vi } from "vitest"

import { MULTIPART_THRESHOLD_BYTES } from "../object-store/validation.js"
import { createLatch, type Latch } from "../testing/concurrency.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { errorOf, FILE_ENV, FILES, fileClient, fileUrl, type FileClient, type Json } from "./file-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"

// Per-Space write slot and the `/v2` body read deadline. The request that holds the slot is pinned while storing the
// original: by then it has passed authorization and read its body, so the handler really holds the slot.

const ROOT = `/v2/spaces/${TREE_SPACE}`
const OTHER_SPACE = "col-slot-other"

let fixture: ApiKeyFixture
let admin: SeededApiKey
let stranger: SeededApiKey
let app: ApiKeyFixture["app"]
let files: FileClient

function open(env: Readonly<Record<string, string>>): void {
  app = fixture.appWithEnv({ ...FILE_ENV, ...env })
  files = fileClient(app, () => admin.token)
}

beforeEach(async () => {
  fixture = await createApiKeyFixture({ engineEnv: FILE_ENV })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  await fixture.admin.query(
    `INSERT INTO principals (id, tenant, roles, entitlements, capabilities)
     VALUES ('principal-stranger', 'tenant-acme', '{}', '{}', ARRAY['knowledge:read', 'knowledge:write'])`,
  )
  await fixture.admin.query(
    `INSERT INTO collections (id, tenant, name, owner_principal_id) VALUES ($1, 'tenant-acme', 'Other', 'principal-alice')`,
    [OTHER_SPACE],
  )
  admin = await fixture.seedKey({ principalId: "principal-alice" })
  stranger = await fixture.seedKey({ principalId: "principal-stranger", capabilities: ["knowledge:read", "knowledge:write"] })
  open({ MIRABASE_DEVELOPER_SPACE_WRITE_CONCURRENCY: "1", MIRABASE_DEVELOPER_SLOT_WAIT_MS: "1" })
})

afterEach(async () => {
  vi.restoreAllMocks()
  await fixture.close()
})

/** Blocks one write while it stores the original, holding the slot. */
async function holdSlot(): Promise<{ readonly done: () => Promise<Response> }> {
  const original = fixture.engine.l0.put.bind(fixture.engine.l0)
  const entered = createLatch()
  const gate = createLatch()
  vi.spyOn(fixture.engine.l0, "put").mockImplementationOnce(async (key, body, meta) => {
    entered.release()
    await gate.wait
    return original(key, body, meta)
  })
  const holding = files.put("/holding.md", "holding the slot")
  await entered.wait
  return {
    done: () => {
      gate.release()
      return holding
    },
  }
}

function request(method: string, path: string, body?: unknown, token = admin.token): Promise<Response> {
  return Promise.resolve(app.request(path, {
    method, headers: keyHeaders(token), ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }))
}

async function expectError(response: Response, status: number, code: string): Promise<Json> {
  expect(response.status, await response.clone().text()).toBe(status)
  const error = await errorOf(response)
  expect(error["code"]).toBe(code)
  return error
}

/** Every write route with a Space in its path. The case below reconciles this list against the route table. */
const SPACE_WRITES: readonly (readonly [string, string, string, unknown])[] = [
  ["PATCH", "/v2/spaces/:space_id", ROOT, { name: "改名" }],
  ["DELETE", "/v2/spaces/:space_id", ROOT, undefined],
  ["PUT", "/v2/spaces/:space_id/members/:principal_id", `${ROOT}/members/principal-stranger`, { role: "viewer" }],
  ["DELETE", "/v2/spaces/:space_id/members/:principal_id", `${ROOT}/members/principal-stranger`, undefined],
  ["POST", "/v2/spaces/:space_id/tree/operations", `${ROOT}/tree/operations`, { operations: [{ op: "mkdir", path: "/d" }] }],
  ["PUT", "/v2/spaces/:space_id/files", fileUrl("/a.md"), "正文"],
  ["PATCH", "/v2/spaces/:space_id/files", fileUrl("/a.md"), { edits: [{ old_text: "a", new_text: "b" }] }],
  ["DELETE", "/v2/spaces/:space_id/files", fileUrl("/a.md"), undefined],
  ["POST", "/v2/spaces/:space_id/files/batch", `${FILES}/batch`, { items: [{ op: "delete", path: "/a.md" }] }],
  ["POST", "/v2/spaces/:space_id/files/revert", fileUrl("/a.md", "", `${FILES}/revert`), { version_id: "ver_x" }],
  ["POST", "/v2/spaces/:space_id/trash/purge", `${ROOT}/trash/purge`, {}],
  ["POST", "/v2/spaces/:space_id/ingest", `${ROOT}/ingest`, { kind: "text", text: "正文" }],
  ["POST", "/v2/spaces/:space_id/snapshots", `${ROOT}/snapshots`, { name: "s" }],
  ["POST", "/v2/spaces/:space_id/webhooks", `${ROOT}/webhooks`, { url: "https://hooks.example.com/in" }],
  ["POST", "/v2/spaces/:space_id/exports", `${ROOT}/exports`, {}],
  ["POST", "/v2/spaces/:space_id/imports", `${ROOT}/imports`, { source_entry_id: "ent_x" }],
  ["POST", "/v2/spaces/:space_id/branches", `${ROOT}/branches`, { name: "b" }],
  ["PATCH", "/v2/spaces/:space_id/branches/:branch_id", `${ROOT}/branches/brn_x`, { name: "b" }],
  ["DELETE", "/v2/spaces/:space_id/branches/:branch_id", `${ROOT}/branches/brn_x`, undefined],
  ["POST", "/v2/spaces/:space_id/branches/:branch_id/checkpoints", `${ROOT}/branches/brn_x/checkpoints`, { name: "c" }],
  ["POST", "/v2/spaces/:space_id/branches/:branch_id/rollback", `${ROOT}/branches/brn_x/rollback`, { checkpoint_id: "bcp_x" }],
  ["POST", "/v2/spaces/:space_id/branches/:branch_id/merge", `${ROOT}/branches/brn_x/merge`, { message: "m" }],
  // The name must match the content to reach the slot: this is the sha256 of the request body `"x"` (JSON-encoded, with
  // quotes).
  ["PUT", "/v2/spaces/:space_id/branches/:branch_id/objects/:sha256", `${ROOT}/branches/brn_x/objects/ba2df4903a2c14e86dc3bcca58911b44ac1d2514b7227bf6eb08cfb978f55a1b`, "x"],
  ["POST", "/v2/spaces/:space_id/uploads", `${ROOT}/uploads`, {
    path: "/big.pdf", size: MULTIPART_THRESHOLD_BYTES + 1, media_type: "application/pdf", checksum_sha256: `${"A".repeat(43)}=`,
  }],
]

/**
 * Write routes with a Space in the path that do not write into a Space. `PUT /v2/spaces/ext:<id>` finds or creates a
 * Space by the caller's own id and, like `POST /v2/spaces`, takes no Space write slot: finding is a read and a created
 * Space does not exist yet.
 */
const NOT_SPACE_WRITES = new Set([
  "PUT /v2/spaces/:space_id",
  // Registered only with memory linking on: a read that is a POST because its start set does not fit a query string.
  "POST /v2/spaces/:space_id/memory/graph",
  // Registered only with the knowledge layer on: a read over a whole table, which takes a retrieval slot, not a write slot.
  "POST /v2/spaces/:space_id/knowledge/tables/:entry_id/aggregate",
])

/** Write routes that exist only when dreaming is on; they take a slot as well. */
const DREAMING_SPACE_WRITES: readonly (readonly [string, string, string, unknown])[] = [
  ["PATCH", "/v2/spaces/:space_id/memory/settings", `${ROOT}/memory/settings`, { memory_dreaming: "off" }],
  ["POST", "/v2/spaces/:space_id/memory/dreams", `${ROOT}/memory/dreams`, {}],
]

/** Write routes that exist only with task records on (`MIRABASE_EXPERIENCE`); they take a slot as well. */
const EXPERIENCE_SPACE_WRITES: readonly (readonly [string, string, string, unknown])[] = [
  ["POST", "/v2/spaces/:space_id/tasks", `${ROOT}/tasks`, {
    trace: { prompt: "p", started_at: "2026-11-30T08:00:00Z", ended_at: "2026-11-30T08:01:00Z", tool_calls: [] },
  }],
]

test.each([["做梦关闭", "off"], ["做梦打开", "dreaming"], ["知识层打开", "knowledge"], ["任务记录打开", "experience"]] as const)("%s: every write route with a Space in its path takes a slot and returns 429 when over the limit and the queue is full; other Spaces are unaffected", async (_label, feature) => {
  const knowledge = feature === "knowledge"
  if (feature === "dreaming") open({ MIRABASE_DEVELOPER_SPACE_WRITE_CONCURRENCY: "1", MIRABASE_DEVELOPER_SLOT_WAIT_MS: "1", MIRABASE_MEMORY_DREAMING: "on" })
  if (knowledge) open({ MIRABASE_DEVELOPER_SPACE_WRITE_CONCURRENCY: "1", MIRABASE_DEVELOPER_SLOT_WAIT_MS: "1", MIRABASE_KNOWLEDGE_MAP: "on" })
  if (feature === "experience") open({ MIRABASE_DEVELOPER_SPACE_WRITE_CONCURRENCY: "1", MIRABASE_DEVELOPER_SLOT_WAIT_MS: "1", MIRABASE_EXPERIENCE: "on" })
  const aggregateRoute = "POST /v2/spaces/:space_id/knowledge/tables/:entry_id/aggregate"
  expect(app.routes.some((route) => `${route.method} ${route.path}` === aggregateRoute)).toBe(knowledge)
  const writes = feature === "dreaming" ? [...SPACE_WRITES, ...DREAMING_SPACE_WRITES]
    : feature === "experience" ? [...SPACE_WRITES, ...EXPERIENCE_SPACE_WRITES] : SPACE_WRITES
  const routed = new Set(app.routes
    .filter((route) => ["POST", "PUT", "PATCH", "DELETE"].includes(route.method) && route.path.startsWith("/v2/spaces/:space_id"))
    .map((route) => `${route.method} ${route.path}`)
    .filter((key) => !NOT_SPACE_WRITES.has(key)))
  expect(new Set(writes.map(([method, route]) => `${method} ${route}`))).toEqual(routed)

  const held = await holdSlot()
  for (const [method, , url, body] of writes) {
    const response = await request(method, url, body)
    const error = await expectError(response, 429, "rate_limited")
    expect(error["retryable"], `${method} ${url}`).toBe(true)
    // The envelope says this is a concurrency slot, not a request rate. The rate bucket headers are omitted: the bucket
    // still has room, and sending them would suggest that no wait is needed.
    expect(error["limit"], `${method} ${url}`).toBe("concurrency")
    expect(response.headers.get("retry-after")).toBe("1")
    expect(response.headers.get("ratelimit-limit")).toBeNull()
  }
  const other = fileUrl("/other.md", "", `/v2/spaces/${OTHER_SPACE}/files`)
  expect((await request("DELETE", other)).status).toBe(404)
  // Reads take no slot.
  expect((await request("GET", `${ROOT}/tree`)).status).toBe(200)
  // The table aggregate is a read: with every write slot of the Space held it still answers (404 for a missing table).
  if (knowledge) expect((await request("POST", `${ROOT}/knowledge/tables/ent_missing/aggregate`, { op: "count" })).status).toBe(404)

  expect((await held.done()).status).toBe(201)
  expect((await files.put("/after.md", "名额还回来了")).status).toBe(201)
})

test("a write that resolves a path first or runs several commands takes one slot and does not block itself at a limit of 1", async () => {
  const first = await files.write("/doc.md", "第一版")
  await files.write("/doc.md", "第二版")
  const reverted = await request("POST", fileUrl("/doc.md", "", `${FILES}/revert`), { version_id: first.version_id })
  expect(reverted.status, await reverted.clone().text()).toBe(200)
  expect(await (await files.get("/doc.md")).text()).toBe("第一版")

  await files.write("/gone-a.md", "a")
  await files.write("/gone-b.md", "b")
  expect((await request("DELETE", fileUrl("/gone-a.md"))).status).toBe(200)
  expect((await request("DELETE", fileUrl("/gone-b.md"))).status).toBe(200)
  const purged = await request("POST", `${ROOT}/trash/purge`, {})
  expect(purged.status, await purged.clone().text()).toBe(200)
  expect(((await purged.json()) as { purged: readonly unknown[] }).purged).toHaveLength(2)
  // Every slot has been returned.
  expect((await files.put("/after.md", "x")).status).toBe(201)
})

test("a handler that throws returns its slot", async () => {
  vi.spyOn(fixture.engine.l0, "put").mockRejectedValueOnce(new Error("disk failed"))
  expect((await files.put("/a.md", "x")).status).toBe(500)
  expect((await files.put("/a.md", "x")).status).toBe(201)
})

test("a Space outside the narrowed scope takes no slot: the caller cannot tell that it exists and is busy", async () => {
  const narrowed = await fixture.seedKey({ principalId: "principal-alice", allowedSpaceIds: [OTHER_SPACE] })
  const held = await holdSlot()
  await expectError(await files.put("/a.md", "x", {}, narrowed.token), 404, "not_found")
  await held.done()
})

type StalledBody = { readonly body: ReadableStream<Uint8Array>; readonly reached: Latch; readonly finish: () => void }

/**
 * A request body that sends one byte and stalls. With `highWaterMark: 0`, `pull` is called only when the handler is
 * actually reading.
 */
function stalledBody(): StalledBody {
  const reached = createLatch()
  const gate = createLatch()
  let pulls = 0
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      pulls += 1
      if (pulls === 1) {
        controller.enqueue(new TextEncoder().encode("{"))
        return
      }
      reached.release()
      await gate.wait
      controller.close()
    },
  }, { highWaterMark: 0 })
  return { body, reached, finish: gate.release }
}

function streamed(method: string, path: string, body: ReadableStream<Uint8Array>, token: string): Promise<Response> {
  return Promise.resolve(app.request(new Request(`http://localhost${path}`, {
    method, headers: keyHeaders(token), body, duplex: "half",
  } as RequestInit)))
}

test("no slot is held while the body is read: a slow request from a key without permission cannot block writes to the Space", async () => {
  const stalled = [stalledBody(), stalledBody(), stalledBody()]
  const inFlight = [
    streamed("PUT", fileUrl("/x"), stalled[0]!.body, stranger.token),
    streamed("POST", `${FILES}/batch`, stalled[1]!.body, stranger.token),
    streamed("POST", `${ROOT}/tree/operations`, stalled[2]!.body, stranger.token),
  ]
  await Promise.all(stalled.map((body) => body.reached.wait))

  expect((await files.put("/owner.md", "owner writes through")).status).toBe(201)

  for (const body of stalled) body.finish()
  // Without an ACL the response is the same as for a missing Space. The other two bodies are invalid JSON and get 400
  // before authorization.
  expect((await Promise.all(inFlight)).map((response) => response.status)).toEqual([404, 400, 400])
})

test("an incomplete request body returns a retryable 408 and writes nothing; the deadline covers JSON and file reads", async () => {
  open({ MIRABASE_DEVELOPER_BODY_READ_TIMEOUT_SECONDS: "1" })
  for (const [method, url] of [["PUT", fileUrl("/slow.md")], ["POST", `${ROOT}/tree/operations`]] as const) {
    const stalled = stalledBody()
    const response = await streamed(method, url, stalled.body, admin.token)
    stalled.finish()
    const error = await expectError(response, 408, "request_timeout")
    expect(error).toMatchObject({ field: "body", retryable: true, remediation: { action: "retry_later" } })
  }
  expect((await fixture.admin.query("SELECT 1 FROM path_nodes")).rows).toEqual([])
})
