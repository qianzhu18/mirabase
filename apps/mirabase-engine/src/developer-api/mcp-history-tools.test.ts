import { afterEach, describe, expect, test } from "vitest"

import { developerMcpToolsets } from "../cloud-api/mcp/developer-tools.js"
import { processUntilIdle } from "../ingest.js"
import { keyHeaders, type ApiKeyFixture } from "./api-key-test-support.js"
import { openProposalWorld, SPACE, type ProposalWorld } from "./proposal-test-support.js"
import { openReadWorld, type ReadWorld } from "./read-root-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"

// The history, branch and proposal tools of the developer MCP, and the automatic proposal of file writes. Every tool is
// one `/v2` request, so these tests check what this layer adds: the request each tool sends, the proposal preference,
// the next step in a refusal, toolsets, and that a narrowed key gets exactly the answer REST gives (outside its Space or
// read root that is 404; with a metadata scope it is the route's 403).

type Outcome = {
  readonly ok: boolean
  readonly body: Record<string, unknown>
  readonly text: string
  /** The `/v2` envelope of a failed result, or the JSON-RPC error of invalid arguments. */
  readonly error?: Record<string, unknown>
}

let closers: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const close of closers) await close()
  closers = []
})

async function proposalWorld(): Promise<ProposalWorld> {
  const world = await openProposalWorld()
  closers.push(() => world.fixture.close())
  return world
}

async function readWorld(): Promise<ReadWorld> {
  const world = await openReadWorld()
  closers.push(() => world.fixture.close())
  return world
}

async function rpc(app: ApiKeyFixture["app"], token: string, method: string, params: unknown, path = "/mcp"): Promise<Record<string, unknown>> {
  const response = await app.request(path, { method: "POST", headers: keyHeaders(token), body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })
  expect(response.status, await response.clone().text()).toBe(200)
  return await response.json() as Record<string, unknown>
}

async function call(app: ApiKeyFixture["app"], token: string, name: string, args: unknown): Promise<Outcome> {
  const reply = await rpc(app, token, "tools/call", { name, arguments: args })
  const rpcError = reply["error"] as Record<string, unknown> | undefined
  if (rpcError !== undefined) return { ok: false, body: {}, text: String(rpcError["message"]), error: rpcError }
  const result = reply["result"] as { isError: boolean; content: readonly { text: string }[]; _meta?: Record<string, unknown> }
  const text = result.content[0]?.text ?? ""
  if (result.isError) return { ok: false, body: {}, text, error: result._meta?.["dev.mirabase/error"] as Record<string, unknown> }
  return { ok: true, body: JSON.parse(text) as Record<string, unknown>, text }
}

async function done(app: ApiKeyFixture["app"], token: string, name: string, args: unknown): Promise<Record<string, unknown>> {
  const outcome = await call(app, token, name, args)
  expect(outcome.ok, `${name}: ${outcome.text}`).toBe(true)
  return outcome.body
}

async function rest(app: ApiKeyFixture["app"], token: string, method: string, path: string, body?: unknown, headers: Readonly<Record<string, string>> = {}): Promise<{ readonly status: number; readonly code: unknown }> {
  const response = await app.request(path, { method, headers: keyHeaders(token, headers), ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  const json = await response.json().catch(() => ({})) as { error?: { code?: unknown } }
  return { status: response.status, code: json.error?.code }
}

const pathQuery = (path: string): string => `path=${encodeURIComponent(path)}`

describe("file history", () => {
  test("history lists the versions, diff compares two, read takes an old version, revert needs if_match and writes a new version", async () => {
    const world = await proposalWorld()
    const { app, owner } = world
    const first = await done(app, owner.token, "mira.files.write", { path: "/notes/plan.md", content: "第一版\n" })
    const second = await done(app, owner.token, "mira.files.write", { path: "/notes/plan.md", content: "第二版\n" })
    const v1 = String(first["version_id"])
    const v2 = String(second["version_id"])

    const history = await done(app, owner.token, "mira.files.history", { path: "/notes/plan.md" })
    expect((history["data"] as readonly { id: string }[]).map((version) => version.id)).toEqual([v2, v1])
    const lineage = await done(app, owner.token, "mira.files.history", { path: "/notes/plan.md", lineage: true })
    expect(lineage["data"]).toEqual(expect.any(Array))

    const diff = await done(app, owner.token, "mira.files.diff", { path: "/notes/plan.md", from: v1 })
    expect(diff).toMatchObject({ from_version_id: v1, to_version_id: v2, identical: false })
    expect(String(diff["unified_diff"])).toContain("+第二版")

    expect((await done(app, owner.token, "mira.files.read", { path: "/notes/plan.md", version: v1 }))["text"]).toBe("第一版\n")

    const missing = await call(app, owner.token, "mira.files.revert", { path: "/notes/plan.md", version_id: v1 })
    expect(missing.error).toMatchObject({ code: -32_602 })
    expect(missing.text).toContain("if_match")
    const stale = await call(app, owner.token, "mira.files.revert", { path: "/notes/plan.md", version_id: v1, if_match: `"${v1}"` })
    expect(stale.error).toMatchObject({ code: "precondition_failed", status: 412 })
    const reverted = await done(app, owner.token, "mira.files.revert", { path: "/notes/plan.md", version_id: v1, if_match: `"${v2}"` })
    expect(reverted["latest_version_id"]).not.toBe(v2)
    expect((await done(app, owner.token, "mira.files.read", { path: "/notes/plan.md" }))["text"]).toBe("第一版\n")
  })

  test("move runs tree operations in order: mkdir, move, copy, delete, then restore by the delete batch", async () => {
    const world = await proposalWorld()
    const { app, owner } = world
    await done(app, owner.token, "mira.files.write", { path: "/a.md", content: "a" })
    await done(app, owner.token, "mira.files.move", {
      operations: [{ op: "mkdir", path: "/archive" }, { op: "move", from: "/a.md", to: "/archive/a.md" }, { op: "copy", from: "/archive/a.md", to: "/b.md" }],
    })
    const listed = await done(app, owner.token, "mira.files.list", { recursive: true })
    expect((listed["data"] as readonly { path: string }[]).map((node) => node.path).sort()).toEqual(["/archive", "/archive/a.md", "/b.md"])
    const invalid = await call(app, owner.token, "mira.files.move", { operations: [{ op: "move", from: "/b.md" }] })
    expect(invalid.error).toMatchObject({ code: -32_602 })
    expect(invalid.text).toContain("to")
    const deleted = await done(app, owner.token, "mira.files.move", { operations: [{ op: "delete", path: "/archive", recursive: true }] })
    const batch = String(deleted["delete_batch_id"])
    await done(app, owner.token, "mira.files.move", { operations: [{ op: "restore", delete_batch_id: batch }] })
    expect((await done(app, owner.token, "mira.files.read", { path: "/archive/a.md" }))["text"]).toBe("a")
  })
})

describe("branches", () => {
  test("open a branch, write and read on it while main is unchanged, diff, checkpoint and roll back, merge only with an idempotency key, retry gives the same result", async () => {
    const world = await proposalWorld()
    const { app, owner } = world
    await done(app, owner.token, "mira.files.write", { path: "/spec.md", content: "main\n" })
    const opened = await done(app, owner.token, "mira.branches.change", { action: "open", name: "draft" })
    const branch = String(opened["id"])
    await done(app, owner.token, "mira.files.write", { path: "/spec.md", content: "branch\n", branch: "draft" })
    await done(app, owner.token, "mira.files.edit", { path: "/spec.md", branch, edits: [{ old_text: "branch", new_text: "branch edit" }] })
    expect((await done(app, owner.token, "mira.files.read", { path: "/spec.md", branch }))["text"]).toBe("branch edit\n")
    expect((await done(app, owner.token, "mira.files.read", { path: "/spec.md" }))["text"]).toBe("main\n")

    const listed = await done(app, owner.token, "mira.branches", { action: "list" })
    expect((listed["data"] as readonly { id: string }[]).map((item) => item.id)).toContain(branch)
    const diff = await done(app, owner.token, "mira.branches", { action: "diff", branch })
    expect(JSON.stringify(diff)).toContain("/spec.md")
    expect((await call(app, owner.token, "mira.branches", { action: "diff" })).error).toMatchObject({ code: -32_602 })

    const checkpoint = await done(app, owner.token, "mira.branches.change", { action: "checkpoint", branch, name: "before-extra" })
    await done(app, owner.token, "mira.files.write", { path: "/extra.md", content: "x", branch })
    await done(app, owner.token, "mira.branches.change", { action: "rollback", branch, checkpoint_id: String(checkpoint["id"]) })
    expect((await call(app, owner.token, "mira.files.read", { path: "/extra.md", branch })).error).toMatchObject({ status: 404 })
    expect((await done(app, owner.token, "mira.branches", { action: "checkpoints", branch }))["data"]).toHaveLength(1)

    const noKey = await call(app, owner.token, "mira.branches.change", { action: "merge", branch, message: "ship" })
    expect(noKey.error).toMatchObject({ code: -32_602 })
    expect(noKey.text).toContain("idempotency_key")
    const merged = await done(app, owner.token, "mira.branches.change", { action: "merge", branch, message: "ship", idempotency_key: "merge-1" })
    expect(merged).toMatchObject({ state: "merged", merged: ["/spec.md"] })
    expect(await done(app, owner.token, "mira.branches.change", { action: "merge", branch, message: "ship", idempotency_key: "merge-1" })).toEqual(merged)
    expect((await done(app, owner.token, "mira.files.read", { path: "/spec.md" }))["text"]).toBe("branch edit\n")

    const other = String((await done(app, owner.token, "mira.branches.change", { action: "open", name: "gone" }))["id"])
    await done(app, owner.token, "mira.branches.change", { action: "abandon", branch: other })
    expect((await done(app, owner.token, "mira.branches", { action: "get", branch: other }))["state"]).toBe("abandoned")
  })
})

describe("proposal write mode", () => {
  test("an Agent in proposal mode: write and edit of another member's file become proposals instead of 403; the owner reads and approves; delete says what to do", async () => {
    const world = await proposalWorld()
    const { app, owner, author } = world
    await done(app, owner.token, "mira.files.write", { path: "/theirs.md", content: "human text\n" })

    const written = await done(app, author.token, "mira.files.write", { space_id: TREE_SPACE, path: "/theirs.md", content: "agent text\n" })
    expect(written, JSON.stringify(written)).toMatchObject({ applied: false, proposal: { proposal_id: written["proposal_id"] } })
    expect(String((written["proposal"] as Record<string, unknown>)["note"])).toContain("reviewer")
    expect((await done(app, owner.token, "mira.files.read", { path: "/theirs.md" }))["text"]).toBe("human text\n")
    const edited = await done(app, author.token, "mira.files.edit", { space_id: TREE_SPACE, path: "/theirs.md", edits: [{ old_text: "human", new_text: "agent" }] })
    expect(edited["applied"]).toBe(false)
    // Own and new files are still written directly: the preference changes only writes that would be 403.
    expect((await done(app, author.token, "mira.files.write", { space_id: TREE_SPACE, path: "/mine.md", content: "mine" }))["version_created"]).toBe(true)

    const proposalId = String(written["proposal_id"])
    const listed = await done(app, owner.token, "mira.proposals", { action: "list" })
    expect((listed["data"] as readonly { id: string }[]).map((item) => item.id)).toEqual(expect.arrayContaining([proposalId, String(edited["proposal_id"])]))
    expect(await done(app, author.token, "mira.proposals", { action: "get", proposal_id: proposalId })).toMatchObject({ id: proposalId, status: "open", path: "/theirs.md" })
    expect(String((await done(app, owner.token, "mira.proposals", { action: "diff", proposal_id: proposalId }))["unified_diff"])).toContain("+agent text")

    // An author cannot approve their own proposal; the owner can.
    expect((await call(app, author.token, "mira.proposals.review", { proposal_id: proposalId, decision: "approve" })).ok).toBe(false)
    await done(app, owner.token, "mira.proposals.review", { proposal_id: proposalId, decision: "approve", message: "ok" })
    expect((await done(app, owner.token, "mira.files.read", { path: "/theirs.md" }))["text"]).toBe("agent text\n")
    await processUntilIdle(world.fixture.engine)

    const deleted = await call(app, author.token, "mira.files.delete", { space_id: TREE_SPACE, path: "/theirs.md" })
    expect(deleted.error).toMatchObject({ code: "proposal_required", status: 403 })
    expect(deleted.text).toContain("ask the user, the Space owner or a reviewer")
    const reverted = await call(app, author.token, "mira.files.revert", { space_id: TREE_SPACE, path: "/theirs.md", version_id: "ver_x", if_match: "\"ver_x\"" })
    expect(reverted.ok).toBe(false)
  })
})

describe("narrowed keys get the answer REST gives", () => {
  test("a key limited to one Space: every new tool returns 404 for another Space, as REST does", async () => {
    const world = await proposalWorld()
    const { app, fixture } = world
    const other = "col-mcp-history-other"
    await fixture.admin.query("INSERT INTO collections (id, tenant, name, owner_principal_id) VALUES ($1, 'tenant-acme', 'other', 'principal-alice')", [other])
    const otherSpace = `/v2/spaces/${other}`
    await rest(app, world.owner.token, "PUT", `${otherSpace}/files?${pathQuery("/secret.md")}`, "secret")
    const narrow = await fixture.seedKey({ principalId: "principal-alice", allowedSpaceIds: [TREE_SPACE] })
    const cases: readonly (readonly [string, Record<string, unknown>, string, string, unknown?])[] = [
      ["mira.files.history", { path: "/secret.md" }, "GET", `${otherSpace}/files/versions?${pathQuery("/secret.md")}`],
      ["mira.files.diff", { path: "/secret.md", from: "ver_x" }, "GET", `${otherSpace}/files/diff?${pathQuery("/secret.md")}&from=ver_x`],
      ["mira.files.revert", { path: "/secret.md", version_id: "ver_x", if_match: "\"ver_x\"" }, "POST", `${otherSpace}/files/revert?${pathQuery("/secret.md")}`, { version_id: "ver_x" }],
      ["mira.files.move", { operations: [{ op: "delete", path: "/secret.md" }] }, "POST", `${otherSpace}/tree/operations`, { operations: [{ op: "delete", path: "/secret.md" }] }],
      ["mira.files.read", { path: "/secret.md" }, "GET", `${otherSpace}/files?${pathQuery("/secret.md")}&view=text`],
      ["mira.branches", { action: "list" }, "GET", `${otherSpace}/branches`],
      ["mira.branches.change", { action: "open", name: "x" }, "POST", `${otherSpace}/branches`, { name: "x" }],
      ["mira.proposals", { action: "list" }, "GET", `${otherSpace}/proposals`],
    ]
    for (const [name, args, method, path, body] of cases) {
      const expected = await rest(app, narrow.token, method, path, body, method === "POST" && name === "mira.files.revert" ? { "if-match": "\"ver_x\"" } : {})
      expect(expected.status, name).toBe(404)
      const outcome = await call(app, narrow.token, name, { space_id: other, ...args })
      expect(outcome.error, name).toMatchObject({ status: 404, code: expected.code })
    }
  })

  test("a member with a read root: history, diff, revert, read and move outside it return 404, as REST does; inside it they work", async () => {
    const world = await readWorld()
    const { app, carol } = world
    const outside = "/outside.md"
    const cases: readonly (readonly [string, Record<string, unknown>, string, string, unknown?])[] = [
      ["mira.files.history", { path: outside }, "GET", `${SPACE}/files/versions?${pathQuery(outside)}`],
      ["mira.files.diff", { path: outside, from: "ver_x" }, "GET", `${SPACE}/files/diff?${pathQuery(outside)}&from=ver_x`],
      ["mira.files.read", { path: outside }, "GET", `${SPACE}/files?${pathQuery(outside)}&view=text`],
      ["mira.files.move", { operations: [{ op: "move", from: outside, to: "/team/moved.md" }] }, "POST", `${SPACE}/tree/operations`, { operations: [{ op: "move", from: outside, to: "/team/moved.md" }] }],
    ]
    for (const [name, args, method, path, body] of cases) {
      const expected = await rest(app, carol.token, method, path, body)
      expect(expected.status, name).toBe(404)
      expect((await call(app, carol.token, name, { space_id: TREE_SPACE, ...args })).error, name).toMatchObject({ status: 404, code: expected.code })
    }
    const revert = await call(app, carol.token, "mira.files.revert", { space_id: TREE_SPACE, path: outside, version_id: "ver_x", if_match: "\"ver_x\"" })
    expect(revert.error).toMatchObject({ status: 404 })
    const inside = await done(app, carol.token, "mira.files.history", { space_id: TREE_SPACE, path: "/team/in.md" })
    expect(inside["data"]).toHaveLength(1)
    // A member with a read root cannot use branches in that Space, on REST and here.
    const branches = await call(app, carol.token, "mira.branches", { space_id: TREE_SPACE, action: "list" })
    expect(branches.error).toMatchObject({ status: (await rest(app, carol.token, "GET", `${SPACE}/branches`)).status })
  })

  test("a key with a metadata scope: the new tools are not listed and return the route's 403, as REST does", async () => {
    const world = await proposalWorld()
    const { app, owner } = world
    const issued = await app.request("/v2/api-keys", {
      method: "POST", headers: keyHeaders(owner.token),
      body: JSON.stringify({ actor_id: "principal-alice", name: "scoped", metadata_scope: { customer: ["acme"] }, grant_capabilities: ["knowledge:read", "knowledge:write"] }),
    })
    expect(issued.status, await issued.clone().text()).toBe(201)
    const scoped = (await issued.json() as { token: string }).token
    const listed = ((await rpc(app, scoped, "tools/list", {}))["result"] as { tools: readonly { name: string }[] }).tools.map((tool) => tool.name)
    for (const name of ["mira.files.history", "mira.files.diff", "mira.files.revert", "mira.files.move", "mira.branches", "mira.branches.change", "mira.proposals", "mira.proposals.review"]) {
      expect(listed, name).not.toContain(name)
    }
    const expected = await rest(app, scoped, "GET", `${SPACE}/files/versions?${pathQuery("/a.md")}`)
    expect(expected).toEqual({ status: 403, code: "scoped_key_route_unavailable" })
    for (const [name, args] of [
      ["mira.files.history", { path: "/a.md" }], ["mira.branches", { action: "list" }], ["mira.proposals", { action: "list" }],
      ["mira.files.move", { operations: [{ op: "mkdir", path: "/d" }] }],
    ] as const) {
      expect((await call(app, scoped, name, args)).error, name).toMatchObject({ status: 403, code: "scoped_key_route_unavailable" })
    }
  })
})

describe("toolsets", () => {
  test("?toolsets= lists only the chosen toolsets and the instructions mention only listed tools; unlisted tools stay callable; an unknown toolset is a 422", async () => {
    const world = await proposalWorld()
    const { app, owner } = world
    const names = async (path: string): Promise<readonly string[]> =>
      ((await rpc(app, owner.token, "tools/list", {}, path))["result"] as { tools: readonly { name: string }[] }).tools.map((tool) => tool.name)
    const all = await names("/mcp")
    const core = await names("/mcp?toolsets=core")
    expect(core).toContain("mira.files.write")
    expect(core).not.toContain("mira.files.history")
    expect(core).not.toContain("mira.answer")
    const history = await names("/mcp?toolsets=core,history")
    expect(history).toContain("mira.branches.change")
    expect(history.length).toBeLessThan(all.length)
    expect(await names(`/mcp?toolsets=${developerMcpToolsets().join(",")}`)).toEqual(all)

    const init = await rpc(app, owner.token, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } }, "/mcp?toolsets=core")
    const instructions = String((init["result"] as Record<string, unknown>)["instructions"])
    for (const mentioned of new Set(instructions.match(/mira(?:\.[a-z]+)+/gu) ?? [])) expect(core, mentioned).toContain(mentioned)

    await rest(app, owner.token, "PUT", `/v2/spaces/${TREE_SPACE}/files?${pathQuery("/x.md")}`, "x")
    const hidden = await app.request("/mcp?toolsets=core", {
      method: "POST", headers: keyHeaders(owner.token),
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "mira.files.history", arguments: { path: "/x.md" } } }),
    })
    expect(((await hidden.json() as { result: { isError: boolean } }).result).isError).toBe(false)

    const unknown = await app.request("/mcp?toolsets=core,nope", { method: "POST", headers: keyHeaders(owner.token), body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) })
    expect(unknown.status).toBe(422)
    expect(await unknown.json()).toMatchObject({ error: { code: "validation_error", field: "toolsets", message: "toolsets: unknown toolset nope; use core, history, memory, ingest, answer" } })
    // The knowledge layer is off here: its toolset is as unknown as it was before the layer existed.
    const knowledge = await app.request("/mcp?toolsets=knowledge", { method: "POST", headers: keyHeaders(owner.token), body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) })
    expect(knowledge.status).toBe(422)
    expect(await knowledge.json()).toMatchObject({ error: { code: "validation_error", field: "toolsets", message: "toolsets: unknown toolset knowledge; use core, history, memory, ingest, answer" } })
  })
})

describe("path segments", () => {
  test("an id, Space or branch of . or .. is invalid params and no request is sent", async () => {
    const world = await proposalWorld()
    const { app, owner } = world
    await done(app, owner.token, "mira.files.write", { path: "/notes/plan.md", content: "一\n" })
    const opened = await done(app, owner.token, "mira.branches.change", { action: "open", name: "feature" })
    const calls: readonly (readonly [string, Record<string, unknown>])[] = [
      ["mira.branches.change", { action: "abandon", branch: ".." }],
      ["mira.branches.change", { action: "abandon", branch: "." }],
      ["mira.branches.change", { action: "abandon", space_id: "..", branch: String(opened["id"] ?? "feature") }],
      ["mira.branches", { action: "get", branch: ".." }],
      ["mira.proposals", { action: "get", proposal_id: ".." }],
      ["mira.files.read", { path: "/notes/plan.md", space_id: ".." }],
      ["mira.memory.forget", { memory_id: ".." }],
    ]
    for (const [name, args] of calls) {
      const outcome = await call(app, owner.token, name, args)
      expect(outcome.ok, `${name} ${JSON.stringify(args)}`).toBe(false)
      expect(outcome.text, `${name} ${JSON.stringify(args)}`).toMatch(/must not be empty|Invalid|invalid/u)
    }
    // The Space and the branch are untouched.
    expect((await rest(app, owner.token, "GET", SPACE)).status).toBe(200)
    const branches = await done(app, owner.token, "mira.branches", { action: "list" })
    expect(JSON.stringify(branches)).toContain("feature")
  })

  test("mira_read refuses a dot segment as an Entry id", async () => {
    const world = await proposalWorld()
    const reply = await rpc(world.app, world.owner.token, "tools/call", { name: "mira_read", arguments: { ref: "mirabase://entries/%2E%2E" } }, "/mcp/lean")
    const result = reply["result"] as { isError?: boolean } | undefined
    expect(reply["error"] !== undefined || result?.isError === true).toBe(true)
  })
})
