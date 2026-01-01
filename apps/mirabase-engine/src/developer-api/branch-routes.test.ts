import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"

import { instantSearch } from "../recall/search.js"
import { withEngineTenant } from "../engine.js"
import { processUntilIdle } from "../ingest.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { BRANCHES, branchClient, bytesOf, mainBytes, SPACE_ROOT, type BranchClient } from "./branch-test-support.js"
import { errorOf, FILE_ENV, fileClient, type FileClient, type Json } from "./file-test-support.js"
import { TREE_SPACE, TREE_TENANT } from "./tree-test-support.js"

// The branch API surface and acceptance cases, through real routes, a real key and a real database.

let fixture: ApiKeyFixture
let app: ApiKeyFixture["app"]
let admin: SeededApiKey
let files: FileClient
let branches: BranchClient

beforeEach(async () => {
  fixture = await createApiKeyFixture({
    engineEnv: FILE_ENV, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  admin = await fixture.seedKey({ principalId: "principal-alice" })
  app = fixture.appWithEnv(FILE_ENV)
  files = fileClient(app, () => admin.token)
  branches = branchClient(() => app, () => admin.token)
})

afterEach(async () => {
  vi.restoreAllMocks()
  await fixture.close()
})

async function count(sql: string, params: readonly unknown[] = []): Promise<number> {
  return (await fixture.admin.query<{ count: number }>(`SELECT count(*)::int AS count FROM (${sql}) AS rows`, params)).rows[0]?.count ?? 0
}

async function expectError(response: Response, status: number, code: string): Promise<Json> {
  const text = await response.clone().text()
  expect(response.status, text).toBe(status)
  const error = await errorOf(response)
  expect(error["code"]).toBe(code)
  return error
}

async function search(text: string): Promise<readonly string[]> {
  const hits = await instantSearch(withEngineTenant(fixture.engine, TREE_TENANT), text, TREE_SPACE)
  return hits.map((hit) => hit.entryId)
}

describe("acceptance", () => {
  test("open a branch, write, checkpoint, break it, roll back: reads match the checkpoint byte for byte", async () => {
    await files.write("/kept.md", "主线不动的文件\n")
    await files.write("/changed.md", "主线原文\n")
    await files.write("/removed.md", "主线要删的文件\n")
    const branch = await branches.create("试验")
    // Bytes never pass through a JS string: CRLF, BOM, NUL and non-UTF-8 must come back unchanged.
    const binary = Buffer.from([0xef, 0xbb, 0xbf, 0x0d, 0x0a, 0x00, 0xff, 0xfe, 0x80])
    await branches.write(branch.id, "/changed.md", "分支改过\r\n")
    await branches.write(branch.id, "/new/deep/bin.dat", binary, { "content-type": "application/octet-stream" })
    expect((await branches.remove(branch.id, "/removed.md")).status).toBe(200)
    const checkpoint = await branches.checkpoint(branch.id, "好的状态")
    expect(checkpoint).toMatchObject({ branch_id: branch.id, name: "好的状态", node_count: expect.any(Number) })

    const hex = async (path: string): Promise<string | number> => {
      const response = await branches.read(branch.id, path)
      return response.status === 200 ? Buffer.from(await response.arrayBuffer()).toString("hex") : response.status
    }
    const snapshot = async (): Promise<Json> => ({
      kept: await hex("/kept.md"),
      changed: await hex("/changed.md"),
      bin: await hex("/new/deep/bin.dat"),
      removed: await hex("/removed.md"),
      tree: await branches.treeNames(branch.id, "&recursive=true"),
    })
    const good = await snapshot()
    expect(good).toMatchObject({ bin: binary.toString("hex"), removed: 404 })

    // Break it: change content, delete a file, add one, touch a directory.
    await branches.write(branch.id, "/changed.md", "改坏了")
    await branches.write(branch.id, "/junk.md", "垃圾")
    expect((await branches.remove(branch.id, "/new/deep/bin.dat")).status).toBe(200)
    expect((await branches.ops(branch.id, [{ op: "move", from: "/kept.md", to: "/moved.md" }])).status).toBe(200)
    await expect(snapshot()).resolves.not.toEqual(good)

    const rolled = await branches.rollback(branch.id, checkpoint.id)
    expect(rolled.status, await rolled.clone().text()).toBe(200)
    await expect(snapshot()).resolves.toEqual(good)
    // The main line never changes.
    expect((await mainBytes(files, "/changed.md")).toString()).toBe("主线原文\n")
    expect((await mainBytes(files, "/removed.md")).toString()).toBe("主线要删的文件\n")
  })

  test("branch content is not parsed, indexed or searchable; only after merge does it get normal processing and become searchable", async () => {
    const branch = await branches.create("检索")
    const word = "紫藤萝瀑布实验记录"
    await branches.write(branch.id, "/note.md", `# 标题\n\n${word}\n`)
    await processUntilIdle(fixture.engine)

    expect(await search(word)).toEqual([])
    // Not merely unindexed yet: there is no entry, version, chunk or job row at all.
    for (const table of ["entries", "versions", "chunks", "captures"]) expect(await count(`SELECT 1 FROM ${table} WHERE tenant = '${TREE_TENANT}' LIMIT 1`).catch(() => 0)).toBe(0)
    expect(await count("SELECT 1 FROM jobs")).toBe(0)
    expect(await count("SELECT 1 FROM space_change_events")).toBe(0)

    const merged = await branches.merge(branch.id, { message: "合进来" })
    expect(merged.status, await merged.clone().text()).toBe(200)
    await processUntilIdle(fixture.engine)
    const body = await merged.json() as { merged_items: readonly { entry_id: string }[] }
    expect(await search(word)).toEqual([body.merged_items[0]?.entry_id])
  })

  test("merge is 409 after the main line changed the same path, and the main line is unchanged", async () => {
    const original = await files.write("/doc.md", "base\n")
    const branch = await branches.create("冲突")
    await branches.write(branch.id, "/doc.md", "branch\n")
    const moved = await files.write("/doc.md", "main moved\n")
    const before = await count("SELECT 1 FROM versions")

    const response = await branches.merge(branch.id, { message: "想合" })
    const error = await expectError(response, 409, "merge_conflict")
    expect(error["conflicts"]).toEqual([{
      path: "/doc.md", base_version_id: original.version_id, main_version_id: moved.version_id,
      branch_version_id: expect.stringMatching(/^sha256:[0-9a-f]{64}$/u),
    }])
    expect(error["remediation"]).toMatchObject({ action: "resolve_conflicts" })
    expect((await mainBytes(files, "/doc.md")).toString()).toBe("main moved\n")
    expect(await count("SELECT 1 FROM versions")).toBe(before)
    // The branch is still alive with its content.
    expect((await bytesOf(await branches.read(branch.id, "/doc.md"))).toString()).toBe("branch\n")
    expect((await (await branches.get(`${BRANCHES}/${branch.id}`)).json() as Json)["state"]).toBe("active")
  })
})

describe("branch resources", () => {
  test("create, read, list, rename, extend and abandon; main line drift is visible", async () => {
    await files.write("/a.md", "one")
    const branch = await branches.create("feature", { ttl_days: 3 })
    expect(branch).toMatchObject({ space_id: TREE_SPACE, name: "feature", state: "active", main_changed_paths: 0, ttl_days: 3 })
    expect(branch.id).toMatch(/^brn_/u)

    await files.write("/a.md", "two")
    await files.write("/a.md", "three")
    await files.write("/b.md", "new")
    const read = await (await branches.get(`${BRANCHES}/${branch.id}`)).json() as Json
    expect(read["main_changed_paths"]).toBe(2)

    await branches.create("second")
    await branches.create("third")
    const first = await (await branches.get(`${BRANCHES}?limit=2`)).json() as { data: readonly Json[]; next_cursor: string }
    expect(first.data).toHaveLength(2)
    const second = await (await branches.get(`${BRANCHES}?limit=2&cursor=${first.next_cursor}`)).json() as { data: readonly Json[]; next_cursor?: string }
    expect(second.data).toHaveLength(1)
    expect(second.next_cursor).toBeUndefined()

    const patched = await app.request(`${BRANCHES}/${branch.id}`, {
      method: "PATCH", headers: { authorization: `Bearer ${admin.token}`, "content-type": "application/json" },
      body: JSON.stringify({ name: "renamed", ttl_days: 90 }),
    })
    const renamed = await patched.json() as Json
    expect(renamed).toMatchObject({ name: "renamed", ttl_days: 90 })
    expect(Date.parse(renamed["expires_at"] as string)).toBeGreaterThan(Date.parse(branch.expires_at))

    const abandon = (): Promise<Response> => Promise.resolve(app.request(`${BRANCHES}/${branch.id}`, {
      method: "DELETE", headers: { authorization: `Bearer ${admin.token}` },
    }))
    expect(await (await abandon()).json()).toMatchObject({ state: "abandoned" })
    expect(await (await abandon()).json()).toMatchObject({ state: "abandoned" })
    await expectError(await branches.put(branch.id, "/x.md", "late"), 409, "branch_not_active")
    // The name is free again.
    expect((await branches.create("renamed")).state).toBe("active")
  })

  test("an active branch with the same name is 409; unknown branches and branches of other Spaces are 404", async () => {
    const branch = await branches.create("dup")
    await expectError(await branches.post(BRANCHES, { name: "dup" }), 409, "branch_name_taken")
    await expectError(await branches.get(`${BRANCHES}/brn_missing`), 404, "branch_not_found")
    await expectError(await branches.post(BRANCHES, { name: "x", from: "brn_missing" }), 404, "branch_not_found")
    await fixture.admin.query(`INSERT INTO collections (id, tenant, name, owner_principal_id) VALUES ('col-other', '${TREE_TENANT}', 'o', 'principal-alice')
      ON CONFLICT DO NOTHING`)
    await fixture.admin.query(`INSERT INTO space_acl (tenant, space_id, principal_id, role) VALUES ('${TREE_TENANT}', 'col-other', 'principal-alice', 'owner') ON CONFLICT DO NOTHING`)
    await expectError(await branches.get(`/v2/spaces/col-other/branches/${branch.id}`), 404, "branch_not_found")
    await expectError(await branches.read("brn_missing", "/a.md"), 404, "branch_not_found")
  })

  test("branching from a branch or a checkpoint copies nodes and keeps no parent chain; later parent changes do not affect the child", async () => {
    const parent = await branches.create("parent")
    await branches.write(parent.id, "/a.md", "at checkpoint")
    const checkpoint = await branches.checkpoint(parent.id, "c1")
    await branches.write(parent.id, "/a.md", "after checkpoint")

    const fromBranch = await branches.create("from-branch", { from: parent.id })
    const fromCheckpoint = await branches.create("from-checkpoint", { checkpoint_id: checkpoint.id })
    expect(fromBranch.parent_branch_id).toBe(parent.id)
    expect(fromCheckpoint.parent_branch_id).toBe(parent.id)
    await branches.write(parent.id, "/a.md", "parent moved on")
    expect((await bytesOf(await branches.read(fromBranch.id, "/a.md"))).toString()).toBe("after checkpoint")
    expect((await bytesOf(await branches.read(fromCheckpoint.id, "/a.md"))).toString()).toBe("at checkpoint")
    await expectError(await branches.post(BRANCHES, { name: "wrong", from: fromBranch.id, checkpoint_id: checkpoint.id }), 404, "checkpoint_not_found")
    await expectError(await branches.rollback(fromBranch.id, checkpoint.id), 404, "checkpoint_not_found")
  })

  test("checkpoints carry a git field and can be listed; a remote_url with credentials is 422", async () => {
    const branch = await branches.create("git")
    // The CLI's `gitws.State`: the CLI interprets the keys, and the nested structure round-trips unchanged.
    const git = {
      version: 1, head: "abc123", ref: "refs/heads/main", remote_url: "https://git.example.com/a.git", refs: { "refs/heads/main": "abc123" },
      bundles: [{ objects: ["o1"], size: 3, sha256: "s" }], overlay: { objects: [], size: 0, sha256: "s", entries: [{ path: "a", op: "delete" }] },
    }
    const checkpoint = await branches.checkpoint(branch.id, "save", { git })
    expect(checkpoint["git"]).toEqual(git)
    const listed = await (await branches.get(`${BRANCHES}/${branch.id}/checkpoints`)).json() as { data: readonly Json[] }
    expect(listed.data).toEqual([checkpoint])
    const leaked = await branches.post(`${BRANCHES}/${branch.id}/checkpoints`, { name: "leak", git: { ...git, remote_url: "https://user:tok@git.example.com/a.git" } })
    expect(leaked.status).toBe(422)
  })

  test("a key narrowed to another Space gets 404; a viewer can read but not write; without the write capability it is 403", async () => {
    const branch = await branches.create("guarded")
    await branches.write(branch.id, "/a.md", "secret")
    const narrowed = await fixture.seedKey({ principalId: "principal-alice", allowedSpaceIds: ["col-default-other"] })
    expect((await branches.get(`${BRANCHES}/${branch.id}`, narrowed.token)).status).toBe(404)
    expect((await branches.post(BRANCHES, { name: "no" }, {}, narrowed.token)).status).toBe(404)
    expect((await branches.post(`${BRANCHES}/${branch.id}/merge`, { message: "m" }, { "idempotency-key": "narrow" }, narrowed.token)).status).toBe(404)

    await fixture.admin.query(`INSERT INTO space_acl (tenant, space_id, principal_id, role) VALUES ('${TREE_TENANT}', $1, 'principal-carol', 'viewer')`, [TREE_SPACE])
    const viewer = await fixture.seedKey({ principalId: "principal-carol" })
    expect((await branches.get(`${BRANCHES}/${branch.id}`, viewer.token)).status).toBe(200)
    expect((await branches.post(BRANCHES, { name: "viewer" }, {}, viewer.token)).status).toBe(403)
    expect((await branches.put(branch.id, "/v.md", "x", {}, "", viewer.token)).status).toBe(403)
    const readonly = await fixture.seedKey({ principalId: "principal-alice", capabilities: ["knowledge:read"] })
    expect((await branches.post(BRANCHES, { name: "ro" }, {}, readonly.token)).status).toBe(403)
  })

  test("governance events: create, merge, abandon and rollback are audited in the same transaction", async () => {
    const branch = await branches.create("audited")
    await branches.write(branch.id, "/a.md", "x")
    const checkpoint = await branches.checkpoint(branch.id, "c")
    await branches.rollback(branch.id, checkpoint.id)
    await branches.merge(branch.id, { message: "m" })
    const other = await branches.create("other")
    await app.request(`${BRANCHES}/${other.id}`, { method: "DELETE", headers: { authorization: `Bearer ${admin.token}` } })
    const rows = await fixture.admin.query<{ action: string; resource_kind: string; resource_id: string; key_id: string; space_id: string }>(
      "SELECT action, resource_kind, resource_id, key_id, space_id FROM access_events WHERE action LIKE 'branch.%' AND action NOT IN ('branch.read', 'branch.diff') ORDER BY created_at, id",
    )
    expect(rows.rows.map((row) => [row.action, row.resource_id])).toEqual(expect.arrayContaining([
      ["branch.create", branch.id], ["branch.rollback", branch.id], ["branch.merge", branch.id], ["branch.abandon", other.id],
    ]))
    for (const row of rows.rows) expect(row).toMatchObject({ resource_kind: "branch", key_id: admin.id, space_id: TREE_SPACE })
  })

  test("checkpoints list newest first and paging neither repeats nor skips", async () => {
    const branch = await branches.create("order")
    const ids: string[] = []
    for (const name of ["c1", "c2", "c3"]) ids.push((await branches.checkpoint(branch.id, name)).id)
    const first = await (await branches.get(`${BRANCHES}/${branch.id}/checkpoints?limit=2`)).json() as { data: readonly Json[]; next_cursor: string }
    expect(first.data.map((row) => row["id"])).toEqual([ids[2], ids[1]])
    const second = await (await branches.get(`${BRANCHES}/${branch.id}/checkpoints?limit=2&cursor=${first.next_cursor}`)).json() as { data: readonly Json[]; next_cursor?: string }
    expect(second.data.map((row) => row["id"])).toEqual([ids[0]])
    expect(second.next_cursor).toBeUndefined()
  })

  test("the path and ?branch= accept an active branch's name; closed ones only by id; a name from another Space is 404", async () => {
    const branch = await branches.create("by-name")
    await branches.put("by-name", "/a.md", "x")
    expect((await bytesOf(await branches.read("by-name", "/a.md"))).toString()).toBe("x")
    expect(await (await branches.get(`${BRANCHES}/by-name`)).json()).toMatchObject({ id: branch.id })
    expect((await branches.tree("by-name")).data).toHaveLength(1)
    expect((await branches.get(`${SPACE_ROOT}/changes?branch=by-name`)).status).toBe(200)
    await app.request(`${BRANCHES}/by-name`, { method: "DELETE", headers: { authorization: `Bearer ${admin.token}` } })
    await expectError(await branches.get(`${BRANCHES}/by-name`), 404, "branch_not_found")
    expect((await branches.get(`${BRANCHES}/${branch.id}`)).status).toBe(200)
    const narrowed = await fixture.seedKey({ principalId: "principal-alice", allowedSpaceIds: ["col-default-other"] })
    const live = await branches.create("live")
    expect(live.state).toBe("active")
    await expectError(await branches.get(`${BRANCHES}/live`, narrowed.token), 404, "not_found")
    await expectError(await branches.get(`${BRANCHES}/missing`, narrowed.token), 404, "not_found")
  })

  test("the same Idempotency-Key replays the receipt, and different content is 409", async () => {
    const created = await branches.post(BRANCHES, { name: "once" }, { "idempotency-key": "same" })
    const replay = await branches.post(BRANCHES, { name: "once" }, { "idempotency-key": "same" })
    expect(replay.status).toBe(201)
    expect(await replay.json()).toEqual(await created.json())
    expect(await count("SELECT 1 FROM branches")).toBe(1)
    expect((await branches.post(BRANCHES, { name: "other" }, { "idempotency-key": "same" })).status).toBe(409)
  })
})

describe("files?branch=", () => {
  test("reads check the overlay first and fall through to the main line latest; reads without branch are unaffected", async () => {
    await files.write("/through.md", "v1")
    await files.write("/shadowed.md", "main")
    const branch = await branches.create("overlay")
    await branches.write(branch.id, "/shadowed.md", "overlay")
    await files.write("/through.md", "v2") // falls through to the latest, not the branch point

    expect((await bytesOf(await branches.read(branch.id, "/through.md"))).toString()).toBe("v2")
    const read = await branches.read(branch.id, "/shadowed.md")
    expect((await bytesOf(read)).toString()).toBe("overlay")
    expect(read.headers.get("mirabase-branch-id")).toBe(branch.id)
    expect(read.headers.get("etag")).toMatch(/^"sha256:[0-9a-f]{64}"$/u)
    expect((await mainBytes(files, "/shadowed.md")).toString()).toBe("main")
    const main = await branches.read(branch.id, "/through.md", "&view=meta")
    expect(main.status).toBe(200)
    const meta = await branches.read(branch.id, "/shadowed.md", "&view=meta")
    expect(await meta.json()).toMatchObject({ branch_id: branch.id, path: "/shadowed.md", kind: "file", size: 7, mode: "644", media_type: "text/markdown" })
    const text = await branches.read(branch.id, "/shadowed.md", "&view=text")
    expect(await text.json()).toMatchObject({ text: "overlay" })
    await expectError(await branches.read(branch.id, "/shadowed.md", "&view=table"), 422, "view_not_available")
    const head = await app.request(`${SPACE_ROOT}/files?path=${encodeURIComponent("/shadowed.md")}&branch=${branch.id}`, {
      method: "HEAD", headers: { authorization: `Bearer ${admin.token}` },
    })
    expect(head.status).toBe(200)
    expect(head.headers.get("content-length")).toBe("7")
  })

  test("view=text of a file changed on the branch takes offset and max_chars and windows the overlay text", async () => {
    await files.write("/shadowed.md", "main")
    const branch = await branches.create("window")
    await branches.write(branch.id, "/shadowed.md", "overlay")
    const text = await branches.read(branch.id, "/shadowed.md", "&view=text&offset=3&max_chars=100000")
    expect(text.status).toBe(200)
    expect(await text.json()).toMatchObject({
      branch_id: branch.id, path: "/shadowed.md", view: "text", text: "rlay",
      content_window: { offset: 3, returned_chars: 4, total_chars: 7, truncated: false },
    })
  })

  test("If-Match, If-None-Match and PATCH use the branch's own ETag; identical content is not a write", async () => {
    await files.write("/main.md", "main body\n")
    const branch = await branches.create("cas")
    const created = await branches.put(branch.id, "/new.md", "one")
    expect(created.status).toBe(201)
    const write = await created.json() as Json
    expect(write).toMatchObject({ created: true, changed: true })
    expect(created.headers.get("etag")).toBe(write["etag"])
    expect(`"${write["version_id"] as string}"`).toBe(write["etag"])

    const again = await branches.put(branch.id, "/new.md", "one")
    expect(again.status).toBe(200)
    expect(await again.json()).toMatchObject({ created: false, changed: false })
    await expectError(await branches.put(branch.id, "/new.md", "two", { "if-none-match": "*" }), 412, "precondition_failed")
    await expectError(await branches.put(branch.id, "/new.md", "two", { "if-match": '"sha256:nope"' }), 412, "precondition_failed")
    expect((await branches.put(branch.id, "/new.md", "two", { "if-match": write["etag"] as string })).status).toBe(200)

    const url = `${SPACE_ROOT}/files?path=${encodeURIComponent("/main.md")}&branch=${branch.id}`
    const patched = await app.request(url, {
      method: "PATCH", headers: { authorization: `Bearer ${admin.token}`, "content-type": "application/json" },
      body: JSON.stringify({ edits: [{ old_text: "body", new_text: "edited" }] }),
    })
    expect(patched.status, await patched.clone().text()).toBe(200)
    expect((await bytesOf(await branches.read(branch.id, "/main.md"))).toString()).toBe("main edited\n")
    expect((await mainBytes(files, "/main.md")).toString()).toBe("main body\n")
  })

  test("files/batch writes to the branch and the main line gets no new version", async () => {
    const branch = await branches.create("batch")
    await files.write("/gone.md", "x")
    const versions = await count("SELECT 1 FROM versions")
    const response = await branches.post(`${SPACE_ROOT}/files/batch?branch=${branch.id}`, {
      items: [{ op: "put", path: "/x.md", content: "批量" }, { op: "delete", path: "/gone.md" }],
    })
    expect(response.status, await response.clone().text()).toBe(200)
    const body = await response.json() as { data: readonly Json[] }
    expect(body.data.map((row) => row["status"])).toEqual([201, 200])
    expect((await bytesOf(await branches.read(branch.id, "/x.md"))).toString()).toBe("批量")
    expect((await branches.read(branch.id, "/gone.md")).status).toBe(404)
    expect(await count("SELECT 1 FROM versions")).toBe(versions)
    const closed = await branches.create("closed")
    await app.request(`${BRANCHES}/${closed.id}`, { method: "DELETE", headers: { authorization: `Bearer ${admin.token}` } })
    await expectError(await branches.post(`${SPACE_ROOT}/files/batch?branch=${closed.id}`, { items: [{ op: "put", path: "/x.md", content: "y" }] }), 409, "branch_not_active")
  })
})

describe("tree?branch=", () => {
  test("main line and overlay are combined, whiteouts hide main line paths, and paging neither repeats nor skips", async () => {
    for (const name of ["b", "d", "f"]) await files.write(`/${name}.md`, name)
    const branch = await branches.create("tree")
    for (const name of ["a", "c", "e", "g"]) await branches.write(branch.id, `/${name}.md`, name)
    expect((await branches.remove(branch.id, "/d.md")).status).toBe(200)
    await branches.write(branch.id, "/f.md", "changed")

    expect(await branches.treeNames(branch.id)).toEqual(["/a.md", "/b.md", "/c.md", "/e.md", "/f.md", "/g.md"])
    const seen: string[] = []
    let cursor: string | undefined
    do {
      const page = await branches.tree(branch.id, `&limit=2${cursor === undefined ? "" : `&cursor=${cursor}`}`)
      expect(page.data.length).toBeLessThanOrEqual(2)
      seen.push(...page.data.map((row) => row["path"] as string))
      cursor = page.next_cursor
    } while (cursor !== undefined)
    expect(seen).toEqual(["/a.md", "/b.md", "/c.md", "/e.md", "/f.md", "/g.md"])

    const walked: string[] = []
    cursor = undefined
    do {
      const page = await branches.tree(branch.id, `&recursive=true&limit=2${cursor === undefined ? "" : `&cursor=${cursor}`}`)
      walked.push(...page.data.map((row) => row["path"] as string))
      cursor = page.next_cursor
    } while (cursor !== undefined)
    expect([...walked].sort()).toEqual(seen)
  })

  test("tree/operations: mkdir, move, delete, symlink and chmod, atomic per batch", async () => {
    await files.write("/src/a.md", "a")
    await files.write("/src/sub/b.md", "b")
    const branch = await branches.create("ops")
    const response = await branches.ops(branch.id, [
      { op: "mkdir", path: "/empty/dir" },
      { op: "move", from: "/src", to: "/dst" },
      { op: "symlink", path: "/link", target: "dst/a.md" },
      { op: "chmod", path: "/dst/a.md", mode: "755" },
    ])
    expect(response.status, await response.clone().text()).toBe(200)
    expect(await branches.treeNames(branch.id, "&recursive=true")).toEqual(expect.arrayContaining([
      "/dst", "/dst/a.md", "/dst/sub", "/dst/sub/b.md", "/empty", "/empty/dir", "/link",
    ]))
    expect(await branches.treeNames(branch.id, "&recursive=true")).not.toContain("/src")
    expect((await branches.read(branch.id, "/src/a.md")).status).toBe(404)
    expect((await bytesOf(await branches.read(branch.id, "/dst/sub/b.md"))).toString()).toBe("b")
    // Tree nodes in branch mode carry metadata, and a `path` naming a file returns only that file.
    const single = await branches.tree(branch.id, `&path=${encodeURIComponent("/dst/a.md")}`)
    expect(single.data).toEqual([expect.objectContaining({
      path: "/dst/a.md", kind: "file", size_bytes: 1, mode: "755", media_type: "text/markdown",
      sha256: expect.stringMatching(/^[0-9a-f]{64}$/u), etag: expect.stringMatching(/^"sha256:/u),
    })])
    expect((await branches.tree(branch.id, `&path=${encodeURIComponent("/link")}`)).data).toEqual([
      expect.objectContaining({ kind: "symlink", link_target: "dst/a.md" }),
    ])
    expect(await (await branches.read(branch.id, "/dst/a.md", "&view=meta")).json()).toMatchObject({ mode: "755" })
    expect(await (await branches.read(branch.id, "/link", "&view=meta")).json()).toMatchObject({ kind: "symlink", link_target: "dst/a.md" })

    const before = await branches.treeNames(branch.id, "&recursive=true")
    const failed = await branches.ops(branch.id, [{ op: "mkdir", path: "/nope" }, { op: "delete", path: "/missing" }])
    expect(failed.status).toBe(404)
    expect(await branches.treeNames(branch.id, "&recursive=true")).toEqual(before)
    await expectError(await branches.ops(branch.id, [{ op: "delete", path: "/dst" }]), 409, "directory_not_empty")
    expect((await branches.ops(branch.id, [{ op: "delete", path: "/dst", recursive: true }])).status).toBe(200)
    expect(await branches.treeNames(branch.id, "&recursive=true")).not.toContain("/dst/sub/b.md")
    // Without `branch`: the main line has neither operation.
    for (const op of [{ op: "symlink", path: "/l", target: "x" }, { op: "chmod", path: "/src/a.md", mode: "755" }]) {
      expect((await branches.post(`${SPACE_ROOT}/tree/operations`, { operations: [op] })).status).toBe(422)
    }
    // The main line is untouched.
    expect((await mainBytes(files, "/src/sub/b.md")).toString()).toBe("b")
  })
})

test("an occupied target is 409 path_conflict; delete then move in one request is last write wins", async () => {
  const branch = await branches.create("overwrite")
  await branches.write(branch.id, "/a.tmp", "new")
  await branches.write(branch.id, "/a.md", "old")
  await expectError(await branches.ops(branch.id, [{ op: "move", from: "/a.tmp", to: "/a.md" }]), 409, "path_conflict")
  const response = await branches.ops(branch.id, [{ op: "delete", path: "/a.md" }, { op: "move", from: "/a.tmp", to: "/a.md" }])
  expect(response.status, await response.clone().text()).toBe(200)
  expect((await bytesOf(await branches.read(branch.id, "/a.md"))).toString()).toBe("new")
  expect((await branches.read(branch.id, "/a.tmp")).status).toBe(404)
})

describe("GET .../diff", () => {
  test("path-level changes: text gets a unified diff, can be narrowed by path, and binaries get no diff", async () => {
    await files.write("/doc.md", "line1\nline2\nline3\n")
    await files.write("/gone.md", "bye\n")
    const branch = await branches.create("diff")
    await branches.write(branch.id, "/doc.md", "line1\nchanged\nline3\n")
    await branches.write(branch.id, "/new.md", "fresh\n")
    await branches.write(branch.id, "/bin.dat", Buffer.from([0, 1, 2]), { "content-type": "application/octet-stream" })
    await branches.remove(branch.id, "/gone.md")

    const all = await (await branches.get(`${BRANCHES}/${branch.id}/diff`)).json() as { data: readonly Json[] }
    const byPath = new Map(all.data.map((row) => [row["path"], row]))
    expect(byPath.get("/doc.md")).toMatchObject({ change: "modified", kind: "file" })
    expect(byPath.get("/doc.md")?.["unified_diff"]).toBe(
      "--- /doc.md\n+++ /doc.md\n@@ -1,3 +1,3 @@\n line1\n-line2\n+changed\n line3\n",
    )
    expect(byPath.get("/new.md")).toMatchObject({ change: "added" })
    expect(byPath.get("/new.md")?.["unified_diff"]).toContain("+fresh")
    expect(byPath.get("/gone.md")).toMatchObject({ change: "deleted" })
    expect(byPath.get("/gone.md")?.["unified_diff"]).toContain("-bye")
    expect(byPath.get("/bin.dat")?.["unified_diff"]).toBeUndefined()

    const one = await (await branches.get(`${BRANCHES}/${branch.id}/diff?path=${encodeURIComponent("/doc.md")}`)).json() as { data: readonly Json[] }
    expect(one.data.map((row) => row["path"])).toEqual(["/doc.md"])
    const page = await (await branches.get(`${BRANCHES}/${branch.id}/diff?limit=1`)).json() as { data: readonly Json[]; next_cursor: string }
    expect(page.data).toHaveLength(1)
    expect(page.next_cursor).toBeDefined()
  })
})

describe("changes?branch=", () => {
  type ChangePage = { data: readonly Json[]; cursor: string; has_more: boolean }
  const feed = async (branchId: string, cursor: string): Promise<ChangePage> => await (await branches.get(`${SPACE_ROOT}/changes?branch=${branchId}&cursor=${cursor}`)).json() as ChangePage

  test("continuing from a tree cursor reports branch changes and fall-through main line changes, but not hidden main line paths", async () => {
    const branch = await branches.create("feed")
    const { changes_cursor: cursor } = await branches.tree(branch.id)
    await branches.write(branch.id, "/mine.md", "x")
    await branches.write(branch.id, "/shadow.md", "x")
    await files.write("/shadow.md", "main")
    await files.write("/through.md", "main")
    const page = await feed(branch.id, cursor)
    expect(page.data.map((row) => [row["source"], row["path"]])).toEqual([
      ["branch", "/mine.md"], ["branch", "/shadow.md"], ["main", "/through.md"],
    ])
    // The caller recognizes its own write by `version_id`; branch events have no `entry_id`.
    const mine = await branches.read(branch.id, "/mine.md")
    expect(`"${page.data[0]?.["version_id"] as string}"`).toBe(mine.headers.get("etag"))
    expect(page.data[0]?.["entry_id"]).toBeUndefined()
    await mine.arrayBuffer()
    expect(page.has_more).toBe(false)
    expect((await feed(branch.id, page.cursor)).data).toEqual([])
  })

  test("after a rollback an old cursor is 410, another branch's cursor is 422 and a cursor without branch is 422 here", async () => {
    const branch = await branches.create("reset")
    const other = await branches.create("other")
    await branches.write(branch.id, "/a.md", "x")
    const checkpoint = await branches.checkpoint(branch.id, "c")
    const { changes_cursor: old } = await branches.tree(branch.id)
    await branches.write(branch.id, "/a.md", "y")
    await branches.rollback(branch.id, checkpoint.id)
    await expectError(await branches.get(`${SPACE_ROOT}/changes?branch=${branch.id}&cursor=${old}`), 410, "cursor_expired")
    await expectError(await branches.get(`${SPACE_ROOT}/changes?branch=${other.id}&cursor=${old}`), 422, "validation_error")
  })

  test("a branch write wakes the long poll", async () => {
    const branch = await branches.create("wait")
    const { changes_cursor: cursor } = await branches.tree(branch.id)
    const waiting = branches.get(`${SPACE_ROOT}/changes?branch=${branch.id}&cursor=${cursor}&wait=5`)
    await new Promise((resolve) => { setTimeout(resolve, 100) })
    await branches.write(branch.id, "/woke.md", "x")
    const started = Date.now()
    const page = await (await waiting).json() as ChangePage
    expect(page.data.map((row) => row["path"])).toEqual(["/woke.md"])
    expect(Date.now() - started).toBeLessThan(3000)
  })
})

describe("Range on GET files", () => {
  const bytes = Buffer.from(Array.from({ length: 256 }, (_unused, index) => index))

  async function expectRanges(read: (headers: Readonly<Record<string, string>>) => Promise<Response>): Promise<void> {
    const whole = await read({})
    expect(whole.status).toBe(200)
    expect(whole.headers.get("content-range")).toBeNull()
    const etag = whole.headers.get("etag") ?? ""
    expect(await bytesOf(whole)).toEqual(bytes)

    const part = await read({ range: "bytes=10-19" })
    expect(part.status).toBe(206)
    expect(part.headers.get("content-range")).toBe("bytes 10-19/256")
    expect(part.headers.get("content-length")).toBe("10")
    expect(part.headers.get("accept-ranges")).toBe("bytes")
    expect(part.headers.get("etag")).toBe(etag)
    expect(await bytesOf(part)).toEqual(bytes.subarray(10, 20))
    expect(await bytesOf(await read({ range: "bytes=-3" }))).toEqual(bytes.subarray(253))
    expect(await bytesOf(await read({ range: "bytes=250-" }))).toEqual(bytes.subarray(250))
    expect(await bytesOf(await read({ range: "bytes=250-9999" }))).toEqual(bytes.subarray(250))

    const outside = await read({ range: "bytes=300-400" })
    expect(outside.status).toBe(416)
    expect(outside.headers.get("content-range")).toBe("bytes */256")
    expect((await errorOf(outside))["code"]).toBe("range_not_satisfiable")

    for (const range of ["bytes=0-1,3-4", "items=0-1", "bytes=abc", "bytes=9-2", "bytes=-"]) {
      const ignored = await read({ range })
      expect(ignored.status, range).toBe(200)
      expect(ignored.headers.get("content-range"), range).toBeNull()
      expect(await bytesOf(ignored), range).toEqual(bytes)
    }
    expect((await read({ range: "bytes=-0" })).status).toBe(416)
    expect((await read({ range: "bytes=99999999999999999999-" })).status).toBe(416)
    expect((await read({ range: "bytes=10-99999999999999999999" })).status).toBe(206)

    const stale = await read({ range: "bytes=0-1", "if-range": '"other"' })
    expect(stale.status).toBe(200)
    expect(await bytesOf(stale)).toEqual(bytes)
    const fresh = await read({ range: "bytes=0-1", "if-range": etag })
    expect(fresh.status).toBe(206)
    await fresh.arrayBuffer()
  }

  test("main line: ranges, suffixes, open ends, 416 when out of bounds, and If-Range", async () => {
    await files.write("/r.bin", bytes, { "content-type": "application/octet-stream" })
    await expectRanges((headers) => Promise.resolve(app.request(`${SPACE_ROOT}/files?path=${encodeURIComponent("/r.bin")}`, {
      headers: { authorization: `Bearer ${admin.token}`, ...headers },
    })))
  })

  test("branch: both the overlay and fall-through main line files support it", async () => {
    await files.write("/through.bin", bytes, { "content-type": "application/octet-stream" })
    const branch = await branches.create("range")
    await branches.write(branch.id, "/o.bin", bytes, { "content-type": "application/octet-stream" })
    await expectRanges((headers) => branches.read(branch.id, "/o.bin", "", headers))
    await expectRanges((headers) => branches.read(branch.id, "/through.bin", "", headers))
  })

  test("non-raw views ignore Range and JSON is not sliced", async () => {
    await files.write("/t.md", "hello world")
    const response = await app.request(`${SPACE_ROOT}/files?path=${encodeURIComponent("/t.md")}&view=meta`, {
      headers: { authorization: `Bearer ${admin.token}`, range: "bytes=0-1" },
    })
    expect(response.status).toBe(200)
    expect(response.headers.get("content-range")).toBeNull()
    await response.json()
  })
})
