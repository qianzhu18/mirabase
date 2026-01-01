import type { ParserAdapters } from "@mirabase/document-parsing"
import { afterEach, beforeEach, describe, expect, test } from "vitest"

import { processUntilIdle } from "../ingest.js"
import { textParsers } from "../ingest/distill-test-support.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { branchClient, type BranchClient } from "./branch-test-support.js"
import { errorOf, FILE_ENV, FILES, fileClient, fileUrl, type FileClient, type Json } from "./file-test-support.js"
import { TREE_SPACE, TREE_TENANT } from "./tree-test-support.js"

// Version diff and lineage, through real routes, a real key and a real database. The PDF "parser" treats the bytes as
// text, which makes the text easy to compare.

const OTHER_SPACE = "col-history-other"
const OPERATIONS = `/v2/spaces/${TREE_SPACE}/tree/operations`

let fixture: ApiKeyFixture
let app: ApiKeyFixture["app"]
let admin: SeededApiKey
let files: FileClient
let branches: BranchClient

const parsers: ParserAdapters = {
  ...textParsers(),
  parsePdf: (file) => Promise.resolve({ content: Buffer.from(file.bytes).toString("utf8").replace(/^%PDF-/u, ""), format: "text" }),
}

beforeEach(async () => {
  fixture = await createApiKeyFixture({
    engineEnv: FILE_ENV, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(), parsers,
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  admin = await fixture.seedKey({ principalId: "principal-alice" })
  app = fixture.appWithEnv(FILE_ENV)
  files = fileClient(app, () => admin.token)
  branches = branchClient(() => app, () => admin.token)
})

afterEach(async () => { await fixture.close() })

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

async function expectError(response: Response, status: number, code: string, field?: string): Promise<void> {
  expect(response.status, await response.clone().text()).toBe(status)
  const error = await errorOf(response)
  expect(error["code"]).toBe(code)
  if (field !== undefined) expect(error["field"]).toBe(field)
}

type Diff = { identical: boolean; basis: string; unified_diff?: string; diff_omitted?: string; from_version_id: string; to_version_id: string }

function diffOf(entryId: string, from: string, to?: string, token?: string): Promise<Response> {
  return get(`/v2/entries/${entryId}/diff?from=${from}${to === undefined ? "" : `&to=${to}`}`, token)
}

type LineageVersion = { version_id: string; kind: string; restored_from?: string; proposal_id?: string; branch_id?: string; parent_version_ids: string[]; message?: string }
type Lineage = { entry_id: string; origin: Json & { kind: string; source?: Json; chain?: Json[]; chain_truncated?: boolean; branch_id?: string }; data: LineageVersion[]; next_cursor?: string }

async function lineageOf(entryId: string, query = "", token?: string): Promise<Lineage> {
  return json<Lineage>(await get(`/v2/entries/${entryId}/lineage${query}`, token))
}

async function copy(from: string, to: string): Promise<string> {
  const body = await json<{ copies: { entry_id: string }[] }>(await send("POST", OPERATIONS, { operations: [{ op: "copy", from, to }] }))
  const id = body.copies[0]?.entry_id
  if (id === undefined) throw new Error("nothing copied")
  return id
}

describe("diff", () => {
  test("text files compare originals: latest by default, and by path and by id give the same result", async () => {
    const first = await files.write("/notes/a.md", "one\ntwo\nthree\n")
    const second = await files.write("/notes/a.md", "one\n2\nthree\n")
    const byId = await json<Diff>(await diffOf(first.entry.id, first.version_id))
    expect(byId).toMatchObject({ identical: false, basis: "original", from_version_id: first.version_id, to_version_id: second.version_id })
    expect(byId.unified_diff).toContain("-two\n+2\n")
    expect(byId.diff_omitted).toBeUndefined()
    const byPath = await json<Diff>(await get(`${FILES}/diff?path=${encodeURIComponent("/notes/a.md")}&from=${first.version_id}&to=${second.version_id}`))
    expect(byPath).toEqual(byId)
    const audit = await fixture.admin.query<{ space_id: string }>("SELECT space_id FROM access_events WHERE action = 'version.diff'")
    expect(audit.rows.map((row) => row.space_id)).toEqual([TREE_SPACE, TREE_SPACE])
  })

  test("identical bytes are identical without reading them, and so is the same version", async () => {
    const first = await files.write("/same.md", "alpha\n")
    await files.write("/same.md", "beta\n")
    const reverted = await json<{ latest_version_id: string }>(await send("POST", `/v2/entries/${first.entry.id}/revert`, { version_id: first.version_id }))
    // Decided even when the original is unreadable: identical only compares hashes.
    await fixture.admin.query("UPDATE captures SET l0_path = 'gone/missing' WHERE version_id = $1", [first.version_id])
    expect(await json<Diff>(await diffOf(first.entry.id, first.version_id, reverted.latest_version_id)))
      .toMatchObject({ identical: true, basis: "original", unified_diff: "" })
    expect(await json<Diff>(await diffOf(first.entry.id, first.version_id, first.version_id))).toMatchObject({ identical: true })
  })

  test("a text file over 1 MiB gets no diff, with reason too_large", async () => {
    const big = `${"x".repeat(1024 * 1024)}\n`
    const first = await files.write("/big.md", big)
    await files.write("/big.md", `${big}tail\n`)
    expect(await json<Diff>(await diffOf(first.entry.id, first.version_id))).toMatchObject({ identical: false, basis: "original", diff_omitted: "too_large" })
  })

  test("non-text files compare parsed text: content_not_ready before processing, a diff after, and not_text when there is no text", async () => {
    const pdf = { "content-type": "application/pdf" }
    const first = await files.write("/doc.pdf", "%PDF-page one\nshared\n", pdf)
    const second = await files.write("/doc.pdf", "%PDF-page two\nshared\n", pdf)
    expect(await json<Diff>(await diffOf(first.entry.id, first.version_id))).toMatchObject({ basis: "text", diff_omitted: "content_not_ready" })
    await processUntilIdle(fixture.engine)
    const parsed = await json<Diff>(await diffOf(first.entry.id, first.version_id, second.version_id))
    expect(parsed).toMatchObject({ basis: "text", identical: false })
    expect(parsed.unified_diff).toContain("-page one\n+page two\n")
    await fixture.admin.query("DELETE FROM documents WHERE version_id = $1", [second.version_id])
    expect(await json<Diff>(await diffOf(first.entry.id, first.version_id, second.version_id))).toMatchObject({ basis: "text", diff_omitted: "not_text" })
  })

  test("someone else's held version gets the same 404 as a missing one; from is required, and branches have their own diff", async () => {
    const first = await files.write("/held.md", "base\n")
    await fixture.admin.query(
      `INSERT INTO versions (id, entry_id, status, actor_kind, actor_ref, parent_version_ids, original_sha256, index_state)
       SELECT 'ver_held_x', entry_id, 'accepted', 'agent', 'principal-editor', ARRAY[id], original_sha256, 'held' FROM versions WHERE id = $1`,
      [first.version_id],
    )
    await fixture.admin.query(
      `INSERT INTO captures (id, version_id, kind, l0_path, object_ref, meta, provenance)
       SELECT 'cap_held_x', 'ver_held_x', kind, l0_path, object_ref, meta, provenance FROM captures WHERE version_id = $1`,
      [first.version_id],
    )
    await fixture.admin.query("UPDATE versions SET capture_id = 'cap_held_x' WHERE id = 'ver_held_x'")
    await fixture.admin.query(
      "INSERT INTO space_acl (tenant, space_id, principal_id, role) VALUES ($1, $2, 'principal-carol', 'editor') ON CONFLICT DO NOTHING",
      [TREE_TENANT, TREE_SPACE],
    )
    const carol = await fixture.seedKey({ principalId: "principal-carol" })
    expect((await diffOf(first.entry.id, first.version_id, "ver_held_x")).status).toBe(200)
    await expectError(await diffOf(first.entry.id, first.version_id, "ver_held_x", carol.token), 404, "not_found", "to")
    await expectError(await diffOf(first.entry.id, "ver_nope"), 404, "not_found", "from")
    await expectError(await get(`/v2/entries/${first.entry.id}/diff`), 422, "validation_error", "from")
    await expectError(await get(`${FILES}/diff?path=%2Fheld.md&from=${first.version_id}&branch=x`), 422, "validation_error", "branch")
    // By path, `path` is among the accepted keys the 422 names.
    const unknown = await get(`${FILES}/diff?path=%2Fheld.md&from=${first.version_id}&depth=1`)
    await expectError(unknown.clone(), 422, "validation_error", "depth")
    expect((await errorOf(unknown))["message"]).toBe("unknown query parameter \"depth\"; this route accepts: path, from, to")
  })
})

describe("lineage", () => {
  test("create, edit, rollback, title change and accepted proposal are each reported as such", async () => {
    const first = await files.write("/l.md", "v1\n")
    const second = await files.write("/l.md", "v2\n")
    await json(await send("POST", `/v2/entries/${first.entry.id}/revert`, { version_id: first.version_id }))
    const lineage = await lineageOf(first.entry.id)
    expect(lineage.origin).toEqual({ kind: "created" })
    expect(lineage.data.map((version) => version.kind)).toEqual(["revert", "edit", "create"])
    expect(lineage.data[0]).toMatchObject({ restored_from: first.version_id, parent_version_ids: [second.version_id] })

    const ingested = await json<{ entry_id: string }>(await send("POST", `/v2/spaces/${TREE_SPACE}/ingest`, { kind: "text", text: "a note" }), 202)
    await json(await send("PATCH", `/v2/entries/${ingested.entry_id}`, { title: "Renamed" }))
    expect((await lineageOf(ingested.entry_id)).data.map((version) => version.kind)).toEqual(["title", "create"])

    // A version written by accepting a proposal carries `accepted_proposal_id`; a rollback to it creates a rollback
    // version, not another acceptance.
    await fixture.admin.query(
      `UPDATE captures SET provenance = provenance || '{"accepted_proposal_id":"prp_1"}'::jsonb WHERE version_id = $1`, [second.version_id],
    )
    await json(await send("POST", `/v2/entries/${first.entry.id}/revert`, { version_id: second.version_id }))
    const after = await lineageOf(first.entry.id)
    expect(after.data.slice(0, 2).map((version) => version.kind)).toEqual(["revert", "revert"])
    expect(after.data.find((version) => version.version_id === second.version_id)).toMatchObject({ kind: "proposal_accept", proposal_id: "prp_1" })
    const latest = await fixture.admin.query<{ provenance: Json }>(
      "SELECT c.provenance FROM captures c JOIN entries e ON e.latest_version_id = c.version_id WHERE e.id = $1", [first.entry.id],
    )
    expect(latest.rows[0]?.provenance["accepted_proposal_id"]).toBeUndefined()
  })

  test("a copy reports copy and its source; rolling back a copy no longer reports copy; a copy of a copy has a chain; by path gives the same result", async () => {
    const source = await files.write("/src.md", "origin\n")
    const copied = await copy("/src.md", "/c1.md")
    const lineage = await lineageOf(copied)
    expect(lineage.origin).toEqual({ kind: "copy", source: { visible: true, entry_id: source.entry.id, version_id: source.version_id } })
    expect(lineage.data.map((version) => version.kind)).toEqual(["copy"])
    expect(await json(await get(`${FILES}/lineage?path=%2Fc1.md`))).toEqual(lineage)

    await files.write("/c1.md", "edited\n")
    const firstCopyVersion = lineage.data[0]?.version_id ?? ""
    await json(await send("POST", `/v2/entries/${copied}/revert`, { version_id: firstCopyVersion }))
    expect((await lineageOf(copied)).data.map((version) => version.kind)).toEqual(["revert", "edit", "copy"])
    const reverted = await fixture.admin.query<{ provenance: Json }>(
      "SELECT c.provenance FROM captures c JOIN entries e ON e.latest_version_id = c.version_id WHERE e.id = $1", [copied],
    )
    expect(reverted.rows[0]?.provenance["lineage"]).toBeUndefined()

    const second = await copy("/c1.md", "/c2.md")
    const chained = await lineageOf(second)
    expect(chained.origin["source"]).toMatchObject({ visible: true, entry_id: copied })
    expect(chained.origin.chain).toEqual([{ visible: true, entry_id: source.entry.id, version_id: source.version_id }])
  })

  test("an invisible hop reports only visible:false with no id and the chain stops there; a purged source gives its id with purged", async () => {
    await fixture.admin.query(
      "INSERT INTO collections (id, tenant, name, owner_principal_id) VALUES ($1, $2, 'other', 'principal-alice')", [OTHER_SPACE, TREE_TENANT],
    )
    await fixture.admin.query(
      "INSERT INTO space_acl (tenant, space_id, principal_id, role) VALUES ($1, $2, 'principal-carol', 'viewer') ON CONFLICT DO NOTHING",
      [TREE_TENANT, TREE_SPACE],
    )
    const carol = await fixture.seedKey({ principalId: "principal-carol" })
    const root = await files.write("/root.md", "root\n")
    const middle = await copy("/root.md", "/middle.md")
    const leaf = await copy("/middle.md", "/leaf.md")
    // Moves the source to a Space carol cannot see: copies stay within one Space, so a cross-Space chain can only arise
    // this way.
    await fixture.admin.query("UPDATE entries SET collection_id = $1 WHERE id = $2", [OTHER_SPACE, root.entry.id])
    expect((await lineageOf(leaf, "", carol.token)).origin).toEqual({
      kind: "copy", source: { visible: true, entry_id: middle, version_id: expect.any(String) as string }, chain: [{ visible: false }],
    })
    expect((await lineageOf(middle, "", carol.token)).origin).toEqual({ kind: "copy", source: { visible: false } })
    expect((await lineageOf(leaf)).origin.chain).toEqual([{ visible: true, entry_id: root.entry.id, version_id: root.version_id }])

    await fixture.admin.query("UPDATE entries SET collection_id = $1 WHERE id = $2", [TREE_SPACE, root.entry.id])
    await json(await send("POST", `/v2/entries/${root.entry.id}/purge`), 202)
    await processUntilIdle(fixture.engine)
    expect((await lineageOf(middle)).origin["source"]).toEqual({ visible: true, entry_id: root.entry.id, version_id: root.version_id, purged: true })
    expect((await lineageOf(leaf)).origin.chain).toEqual([{ visible: true, entry_id: root.entry.id, version_id: root.version_id, purged: true }])
  })

  test("a copy chain has at most 16 hops, and beyond that it is chain_truncated", async () => {
    await files.write("/h0.md", "hop\n")
    let last = ""
    for (let hop = 1; hop <= 18; hop += 1) last = await copy(`/h${String(hop - 1)}.md`, `/h${String(hop)}.md`)
    const lineage = await lineageOf(last)
    expect(lineage.origin.chain).toHaveLength(16)
    expect(lineage.origin.chain_truncated).toBe(true)
  })

  test("a version merged into the main line reports branch_merge, which is also the origin of files the merge creates", async () => {
    const existing = await files.write("/merged.md", "main\n")
    const branch = await branches.create("lineage")
    await branches.write(branch.id, "/merged.md", "branch\n")
    await branches.write(branch.id, "/fresh.md", "new on branch\n")
    const merged = await json<{ merged_items: { path: string; entry_id: string }[] }>(await branches.merge(branch.id, { message: "merge it" }))
    const fresh = merged.merged_items.find((item) => item.path === "/fresh.md")?.entry_id ?? ""
    expect((await lineageOf(fresh)).origin).toEqual({ kind: "branch_merge", branch_id: branch.id })
    const updated = await lineageOf(existing.entry.id)
    expect(updated.origin).toEqual({ kind: "created" })
    expect(updated.data[0]).toMatchObject({ kind: "branch_merge", branch_id: branch.id, message: "merge it" })
  })

  test("paging is newest first with cursor times that never pass through a JS Date; a bad cursor is 422; a narrowed key cannot see files of other Spaces", async () => {
    let write = await files.write("/paged.md", "0\n")
    const entryId = write.entry.id
    const ids = [write.version_id]
    for (let round = 1; round < 5; round += 1) {
      write = await files.write("/paged.md", `${String(round)}\n`)
      ids.push(write.version_id)
    }
    // Versions within the same microsecond are ordered by id; a cursor with millisecond precision would skip or repeat
    // rows here.
    await fixture.admin.query("UPDATE versions SET created_at = '2026-11-07 10:00:00.123456+00' WHERE entry_id = $1", [entryId])
    const seen: string[] = []
    let cursor: string | undefined
    for (;;) {
      const page = await lineageOf(entryId, `?limit=2${cursor === undefined ? "" : `&cursor=${cursor}`}`)
      seen.push(...page.data.map((version) => version.version_id))
      if (page.next_cursor === undefined) break
      cursor = page.next_cursor
    }
    expect(seen).toEqual([...ids].sort().reverse())
    await expectError(await get(`/v2/entries/${entryId}/lineage?cursor=bad`), 422, "validation_error", "cursor")

    await fixture.admin.query(
      "INSERT INTO collections (id, tenant, name, owner_principal_id) VALUES ($1, $2, 'other', 'principal-alice')", [OTHER_SPACE, TREE_TENANT],
    )
    const other = fileClient(app, () => admin.token, `/v2/spaces/${OTHER_SPACE}/files`)
    const foreign = await other.write("/x.md", "x\n")
    const bound = await fixture.seedKey({ principalId: "principal-alice", allowedSpaceIds: [TREE_SPACE] })
    const foreignPath = `/v2/spaces/${OTHER_SPACE}/files`
    expect((await get(`${foreignPath}/lineage?path=%2Fx.md`, bound.token)).status).toBe(404)
    expect((await get(`${foreignPath}/diff?path=%2Fx.md&from=${foreign.version_id}`, bound.token)).status).toBe(404)
    expect((await get(`${foreignPath}/lineage?path=%2Fx.md`)).status).toBe(200)
    expect((await get(fileUrl("/x.md", `&from=${foreign.version_id}`, `${foreignPath}/diff`))).status).toBe(200)
  })
})
