import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"

import { processUntilIdle } from "../ingest.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { BRANCHES, branchClient, bytesOf, mainBytes, SPACE_ROOT, type BranchClient } from "./branch-test-support.js"
import { errorOf, FILE_ENV, fileClient, type FileClient, type Json } from "./file-test-support.js"
import { TREE_SPACE, TREE_TENANT } from "./tree-test-support.js"

// Merge, the step that writes the main line, through real routes, a real key and a real database.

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

type MergeBody = {
  readonly branch_id: string
  readonly state: string
  readonly merged: readonly string[]
  readonly skipped: readonly string[]
  readonly merged_items: readonly (Json & { readonly path: string; readonly op: string; readonly entry_id?: string; readonly version_id?: string })[]
  readonly skipped_items: readonly Json[]
}

async function merged(response: Response): Promise<MergeBody> {
  const text = await response.clone().text()
  expect(response.status, text).toBe(200)
  return await response.json() as MergeBody
}

async function mainTree(): Promise<readonly string[]> {
  const body = await (await branches.get(`${SPACE_ROOT}/tree?recursive=true`)).json() as { data: readonly Json[] }
  return body.data.map((row) => row["path"] as string).sort()
}

async function usage(metric: string): Promise<number> {
  const rows = await fixture.admin.query<{ used: string }>(
    "SELECT used::text AS used FROM api_usage_counters WHERE space_id = $1 AND metric = $2 ORDER BY window_start DESC LIMIT 1",
    [TREE_SPACE, metric],
  )
  return Number(rows.rows[0]?.used ?? 0)
}

test("merge writes the main line: create, update, delete and mkdir; message and merger are recorded on the version, writes counts once per path and the branch becomes merged", async () => {
  const updated = await files.write("/update.md", "old")
  await files.write("/remove.md", "gone")
  const branch = await branches.create("full")
  await branches.write(branch.id, "/create.md", "new")
  await branches.write(branch.id, "/update.md", "changed")
  await branches.remove(branch.id, "/remove.md")
  await branches.ops(branch.id, [{ op: "mkdir", path: "/dir" }])
  const writes = await usage("writes")

  const body = await merged(await branches.merge(branch.id, { message: "第一次合并" }))
  expect(body).toMatchObject({ branch_id: branch.id, state: "merged", skipped: [], skipped_items: [] })
  expect([...body.merged].sort()).toEqual(["/create.md", "/dir", "/remove.md", "/update.md"])
  expect(new Map(body.merged_items.map((row) => [row.path, row.op]))).toEqual(new Map([
    ["/create.md", "create"], ["/update.md", "update"], ["/remove.md", "delete"], ["/dir", "mkdir"],
  ]))
  expect((await mainBytes(files, "/create.md")).toString()).toBe("new")
  expect((await mainBytes(files, "/update.md")).toString()).toBe("changed")
  expect((await files.get("/remove.md")).status).toBe(404)
  expect(await mainTree()).toEqual(["/create.md", "/dir", "/update.md"])

  const update = body.merged_items.find((row) => row.path === "/update.md")
  const version = (await fixture.admin.query<{ message: string; actor_ref: string; parent_version_ids: readonly string[] }>(
    "SELECT message, actor_ref, parent_version_ids FROM versions WHERE id = $1", [update?.version_id],
  )).rows[0]
  expect(version).toEqual({ message: "第一次合并", actor_ref: "principal-alice", parent_version_ids: [updated.version_id] })
  const create = body.merged_items.find((row) => row.path === "/create.md")
  expect((await fixture.admin.query<{ message: string; actor_ref: string }>(
    "SELECT message, actor_ref FROM versions WHERE id = $1", [create?.version_id],
  )).rows[0]).toEqual({ message: "第一次合并", actor_ref: "principal-alice" })
  expect(await usage("writes") - writes).toBe(3)

  // The change feed reports per path, and merged content goes through normal processing.
  const events = await fixture.admin.query<{ op: string; path: string }>("SELECT op, path FROM space_change_events ORDER BY seq DESC LIMIT 3")
  expect(new Set(events.rows.map((row) => `${row.op} ${row.path}`))).toEqual(new Set(["create /create.md", "update /update.md", "delete /remove.md"]))
  await processUntilIdle(fixture.engine)
  expect(await (await files.get("/create.md", "&view=meta")).json()).toMatchObject({ knowledge: { state: "indexed" } })

  await expect(errorOf(await branches.put(branch.id, "/late.md", "x"))).resolves.toMatchObject({ code: "branch_not_active" })
  await expect(errorOf(await Promise.resolve(app.request(`${BRANCHES}/${branch.id}`, {
    method: "DELETE", headers: { authorization: `Bearer ${admin.token}` },
  })))).resolves.toMatchObject({ code: "branch_not_active" })
})

test("requires Idempotency-Key; the same key replays the receipt without writing the main line again, even for a merged branch", async () => {
  const branch = await branches.create("idem")
  await branches.write(branch.id, "/a.md", "x")
  const missing = await branches.post(`${BRANCHES}/${branch.id}/merge`, { message: "m" })
  expect(missing.status).toBe(422)
  expect(await errorOf(missing)).toMatchObject({ field: "Idempotency-Key" })

  const first = await merged(await branches.merge(branch.id, { message: "m" }, { "idempotency-key": "merge-once" }))
  const versions = await fixture.admin.query("SELECT 1 FROM versions")
  const replay = await merged(await branches.merge(branch.id, { message: "m" }, { "idempotency-key": "merge-once" }))
  expect(replay).toEqual(first)
  expect((await fixture.admin.query("SELECT 1 FROM versions")).rows).toHaveLength(versions.rows.length)
  expect((await branches.merge(branch.id, { message: "other" }, { "idempotency-key": "merge-once" })).status).toBe(409)
})

test("paths merges only those paths and the branch stays alive; merged paths leave the branch and do not conflict with themselves next time", async () => {
  const branch = await branches.create("partial")
  await branches.write(branch.id, "/one.md", "1")
  await branches.write(branch.id, "/keep/two.md", "2")
  await branches.write(branch.id, "/keep/three.md", "3")

  const first = await merged(await branches.merge(branch.id, { message: "只合一个", paths: ["/one.md"] }))
  expect(first).toMatchObject({ state: "active", skipped: [] })
  expect(first.merged).toEqual(["/one.md"])
  expect((await files.get("/keep/two.md")).status).toBe(404)
  // After removal the read falls through to the main line, with identical bytes.
  expect((await bytesOf(await branches.read(branch.id, "/one.md"))).toString()).toBe("1")

  await files.write("/one.md", "main moved")
  const second = await merged(await branches.merge(branch.id, { message: "再合一个目录", paths: ["/keep"] }))
  expect(second.merged).toEqual(expect.arrayContaining(["/keep/two.md", "/keep/three.md"]))
  const third = await merged(await branches.merge(branch.id, { message: "收尾" }))
  expect(third.state).toBe("merged")
})

test("on_conflict: keep_main skips conflicting paths and merges the rest; keep_branch overwrites the main line with the branch", async () => {
  await files.write("/a.md", "base")
  await files.write("/b.md", "base")
  const left = await branches.create("left")
  await branches.write(left.id, "/a.md", "left")
  await branches.write(left.id, "/free.md", "free")
  await files.write("/a.md", "main")

  const kept = await merged(await branches.merge(left.id, { message: "m", on_conflict: "keep_main" }))
  expect(kept.skipped).toEqual(["/a.md"])
  expect(kept.skipped_items).toEqual([{ path: "/a.md", reason: "kept_main" }])
  expect((await mainBytes(files, "/a.md")).toString()).toBe("main")
  expect((await mainBytes(files, "/free.md")).toString()).toBe("free")

  const right = await branches.create("right")
  await branches.write(right.id, "/b.md", "right")
  await files.write("/b.md", "main again")
  const overwritten = await merged(await branches.merge(right.id, { message: "m", on_conflict: "keep_branch" }))
  expect(overwritten.merged).toEqual(["/b.md"])
  expect((await mainBytes(files, "/b.md")).toString()).toBe("right")
})

test("the main line already matching the branch, or both sides deleting, is not a conflict and creates no version", async () => {
  await files.write("/same.md", "base")
  await files.write("/gone.md", "base")
  const branch = await branches.create("settled")
  await branches.write(branch.id, "/same.md", "converged")
  await branches.remove(branch.id, "/gone.md")
  await files.write("/same.md", "converged")
  expect((await files.remove("/gone.md")).status).toBe(200)
  const versions = (await fixture.admin.query("SELECT 1 FROM versions")).rows.length

  const body = await merged(await branches.merge(branch.id, { message: "m" }))
  expect(body.merged).toEqual([])
  expect(new Set(body.skipped_items.map((row) => row["reason"]))).toEqual(new Set(["unchanged"]))
  expect((await fixture.admin.query("SELECT 1 FROM versions")).rows).toHaveLength(versions)
})

test("symlinks stay out of the main line and are listed in skipped; mode=755 is written to mirabase.mode in metadata", async () => {
  const branch = await branches.create("modes")
  await branches.put(branch.id, "/bin/run.sh", "#!/bin/sh\n", { "content-type": "text/x-shellscript" }, "&mode=755")
  await branches.ops(branch.id, [{ op: "symlink", path: "/latest", target: "bin/run.sh" }])
  const body = await merged(await branches.merge(branch.id, { message: "m" }))
  expect(body.skipped).toEqual(["/latest"])
  expect(body.skipped_items).toEqual([{ path: "/latest", reason: "symlink" }])
  expect(await mainTree()).toEqual(["/bin", "/bin/run.sh"])
  expect(await (await files.get("/bin/run.sh", "&view=meta")).json()).toMatchObject({ metadata: { "mirabase.mode": "755" } })
  // In another branch, renaming the fall-through file keeps the executable bit.
  const next = await branches.create("next")
  await branches.ops(next.id, [{ op: "move", from: "/bin/run.sh", to: "/bin/go.sh" }])
  expect(await (await branches.read(next.id, "/bin/go.sh", "&view=meta")).json()).toMatchObject({ mode: "755" })
})

test("a branch that only sets the executable bit merges it: same bytes with another mode are a change", async () => {
  await files.write("/bin/tool.sh", "#!/bin/sh\n", { "content-type": "text/x-shellscript" })
  const branch = await branches.create("chmod")
  await branches.put(branch.id, "/bin/tool.sh", "#!/bin/sh\n", { "content-type": "text/x-shellscript" }, "&mode=755")
  await merged(await branches.merge(branch.id, { message: "chmod" }))
  expect(await (await files.get("/bin/tool.sh", "&view=meta")).json()).toMatchObject({ metadata: { "mirabase.mode": "755" } })
})

test("moving a directory: a multi-level subtree merges into the main line and nothing of the old directory remains", async () => {
  await files.write("/src/a.md", "a")
  await files.write("/src/sub/deep/b.md", "b")
  const branch = await branches.create("move")
  expect((await branches.ops(branch.id, [{ op: "move", from: "/src", to: "/dst" }])).status).toBe(200)
  await merged(await branches.merge(branch.id, { message: "搬家" }))
  expect(await mainTree()).toEqual(["/dst", "/dst/a.md", "/dst/sub", "/dst/sub/deep", "/dst/sub/deep/b.md"])
  expect((await mainBytes(files, "/dst/sub/deep/b.md")).toString()).toBe("b")
})

test("a file and a directory swapping places also merge; the whole merge is void if the main line added to the directory meanwhile", async () => {
  await files.write("/thing", "file")
  await files.write("/folder/inner.md", "inner")
  const branch = await branches.create("swap")
  await branches.remove(branch.id, "/thing")
  await branches.write(branch.id, "/thing/child.md", "under dir")
  expect((await branches.ops(branch.id, [{ op: "delete", path: "/folder", recursive: true }])).status).toBe(200)
  await branches.write(branch.id, "/folder", "now a file")
  await merged(await branches.merge(branch.id, { message: "互换" }))
  expect((await mainBytes(files, "/thing/child.md")).toString()).toBe("under dir")
  expect((await mainBytes(files, "/folder")).toString()).toBe("now a file")

  await files.write("/dir/a.md", "a")
  const blocked = await branches.create("blocked")
  await branches.write(blocked.id, "/other.md", "first path")
  expect((await branches.ops(blocked.id, [{ op: "delete", path: "/dir", recursive: true }])).status).toBe(200)
  await branches.write(blocked.id, "/dir", "file")
  await files.write("/dir/late.md", "main added this")
  const response = await branches.merge(blocked.id, { message: "挡住" })
  expect(response.status, await response.clone().text()).toBe(409)
  expect((await files.get("/other.md")).status).toBe(404)
  expect((await mainBytes(files, "/dir/a.md")).toString()).toBe("a")
})

describe("branch directory nodes meeting a later main line file", () => {
  type Conflict = { readonly path: string; readonly main_version_id: string | null }

  async function conflictsOf(response: Response): Promise<readonly Conflict[]> {
    expect(response.status, await response.clone().text()).toBe(409)
    return (await response.json() as { error: { conflicts: readonly Conflict[] } }).error.conflicts
  }

  /** The main line does `PUT /a` only after the branch does `mkdir /a`. */
  async function mkdirRace(): Promise<{ readonly branchId: string; readonly versionId: string }> {
    const branch = await branches.create("mkdir-race")
    expect((await branches.ops(branch.id, [{ op: "mkdir", path: "/a" }])).status).toBe(200)
    const written = await files.write("/a", "main file")
    return { branchId: branch.id, versionId: written["version_id"] as string }
  }

  /** The main line has directory `/d`, the branch deletes it, then the main line replaces `/d` with a file. */
  async function rmdirRace(): Promise<{ readonly branchId: string; readonly versionId: string }> {
    expect((await branches.post(`${SPACE_ROOT}/tree/operations`, { operations: [{ op: "mkdir", path: "/d" }] })).status).toBe(200)
    const branch = await branches.create("rmdir-race")
    expect((await branches.ops(branch.id, [{ op: "delete", path: "/d", recursive: true }])).status).toBe(200)
    expect((await branches.post(`${SPACE_ROOT}/tree/operations`, { operations: [{ op: "delete", path: "/d", recursive: true }] })).status).toBe(200)
    const written = await files.write("/d", "main file")
    return { branchId: branch.id, versionId: written["version_id"] as string }
  }

  for (const [name, race, path] of [["mkdir", mkdirRace, "/a"], ["rmdir", rmdirRace, "/d"]] as const) {
    test(`${name} abort：报冲突，主线的文件还在`, async () => {
      const { branchId, versionId } = await race()
      expect(await conflictsOf(await branches.merge(branchId, { message: "m" }))).toEqual([expect.objectContaining({ path, main_version_id: versionId })])
      expect((await mainBytes(files, path)).toString()).toBe("main file")
    })

    test(`${name} keep_main：跳过这一条，主线的文件还在`, async () => {
      const { branchId } = await race()
      const body = await merged(await branches.merge(branchId, { message: "m", on_conflict: "keep_main" }))
      expect(body.merged).toEqual([])
      expect(body.skipped_items).toEqual([{ path, reason: "kept_main" }])
      expect((await mainBytes(files, path)).toString()).toBe("main file")
    })
  }

  test("mkdir keep_branch: the caller chose the branch, so the file goes to trash and the directory is created", async () => {
    const { branchId } = await mkdirRace()
    const body = await merged(await branches.merge(branchId, { message: "m", on_conflict: "keep_branch" }))
    expect(body.merged_items).toEqual([{ path: "/a", op: "mkdir" }])
    expect(await mainTree()).toEqual(["/a"])
    const trashed = await fixture.admin.query<{ deleted: boolean }>("SELECT deleted FROM entries WHERE tenant = $1 AND deleted", [TREE_TENANT])
    expect(trashed.rows.length).toBe(1)
  })

  test("rmdir keep_branch: the caller chose the branch, so the file goes to trash", async () => {
    const { branchId } = await rmdirRace()
    const body = await merged(await branches.merge(branchId, { message: "m", on_conflict: "keep_branch" }))
    expect(body.merged_items.map((item) => [item.path, item.op])).toEqual([["/d", "delete"]])
    expect((await files.get("/d")).status).toBe(404)
  })

  test("files under a directory follow the directory: keep_main writes nothing beneath a main line file", async () => {
    const branch = await branches.create("under")
    await branches.write(branch.id, "/a/b.md", "under a")
    await files.write("/a", "main file")
    const conflicts = await conflictsOf(await branches.merge(branch.id, { message: "m" }))
    expect(conflicts.map((conflict) => conflict.path).sort()).toEqual(["/a", "/a/b.md"])
    const body = await merged(await branches.merge(branch.id, { message: "m", on_conflict: "keep_main" }))
    expect(body.merged).toEqual([])
    expect((await mainBytes(files, "/a")).toString()).toBe("main file")
  })

  test("the main line directory is still a directory: rmdir and mkdir are not conflicts", async () => {
    expect((await branches.post(`${SPACE_ROOT}/tree/operations`, { operations: [{ op: "mkdir", path: "/keep" }] })).status).toBe(200)
    const branch = await branches.create("plain")
    expect((await branches.ops(branch.id, [{ op: "delete", path: "/keep", recursive: true }, { op: "mkdir", path: "/fresh" }])).status).toBe(200)
    const body = await merged(await branches.merge(branch.id, { message: "m" }))
    expect([...body.merged].sort()).toEqual(["/fresh", "/keep"])
    expect(await mainTree()).toEqual(["/fresh"])
  })
})

test("a merge of more than 1000 paths is 409 merge_too_large and writes nothing", async () => {
  const branch = await branches.create("huge")
  await fixture.admin.query(
    `INSERT INTO branch_nodes (tenant, branch_id, path_key, parent_key, path, path_norm, op, kind, mode, updated_by, change_seq)
     SELECT $1, $2, md5(n::text) || md5(n::text), repeat('0', 64), '/d' || n, '/d' || n, 'put', 'dir', NULL, 'principal-alice', n
       FROM generate_series(1, 1001) AS n`,
    [TREE_TENANT, branch.id],
  )
  const response = await branches.merge(branch.id, { message: "太大" })
  expect(response.status).toBe(409)
  expect(await errorOf(response)).toMatchObject({ code: "merge_too_large", remediation: { action: "split_request" } })
  expect(await mainTree()).toEqual([])
})

describe("write_mode", () => {
  async function agent(): Promise<SeededApiKey> {
    await fixture.admin.query("UPDATE principals SET roles = ARRAY['agent'] WHERE id = 'principal-carol'")
    await fixture.admin.query(
      "INSERT INTO space_acl (tenant, space_id, principal_id, role) VALUES ($1, $2, 'principal-carol', 'editor')", [TREE_TENANT, TREE_SPACE],
    )
    return fixture.seedKey({ principalId: "principal-carol" })
  }

  test("a proposal agent can open a branch and change others' files in it; merging others' files is 403, while its own and new files merge directly", async () => {
    await files.write("/theirs.md", "human")
    const { token } = await agent()
    const branch = await branches.create("agent-work", {}, token)
    expect((await branches.put(branch.id, "/theirs.md", "agent edit", {}, "", token)).status).toBe(200)
    expect((await branches.put(branch.id, "/mine.md", "agent new", {}, "", token)).status).toBe(201)

    const denied = await branches.merge(branch.id, { message: "m" }, {}, token)
    expect(denied.status).toBe(403)
    expect(await errorOf(denied)).toMatchObject({ code: "proposal_required" })
    expect((await mainBytes(files, "/theirs.md")).toString()).toBe("human")
    expect((await files.get("/mine.md")).status).toBe(404)

    const partial = await merged(await branches.merge(branch.id, { message: "只合自己的", paths: ["/mine.md"] }, {}, token))
    expect(partial.merged).toEqual(["/mine.md"])
    const actor = await fixture.admin.query<{ actor_ref: string; message: string }>("SELECT actor_ref, message FROM versions WHERE id = $1", [partial.merged_items[0]?.version_id])
    expect(actor.rows[0]).toEqual({ actor_ref: "principal-carol", message: "只合自己的" })

    // A different merger: the Space owner has no such restriction.
    const human = await merged(await branches.merge(branch.id, { message: "主人合" }))
    expect(human.merged).toEqual(["/theirs.md"])
    expect((await mainBytes(files, "/theirs.md")).toString()).toBe("agent edit")
  })
})
