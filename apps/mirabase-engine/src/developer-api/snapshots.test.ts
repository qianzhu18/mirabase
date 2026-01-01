import { afterEach, beforeEach, expect, test } from "vitest"

import { processUntilIdle } from "../ingest.js"
import { createMirabaseTenantLifecyclePort, processPendingTenantDeletionCleanupForWorker } from "../tenancy/tenant-lifecycle.js"
import { fileUrl, FILES } from "./file-test-support.js"
import {
  CHANGES, ENV, OPERATIONS, SPACE, TREE, changesCursor, entryIdOf, openReadWorld, send, type ChangePage, type ReadWorld,
} from "./read-root-test-support.js"
import { TREE_TENANT } from "./tree-test-support.js"
import { failureOf, ok } from "./write-root-test-support.js"

// Space snapshots. Fixture in `read-root-test-support.ts`: alice is the owner and carol is an editor with read root
// `/team`.
// Four files: /team/in.md, /team/sub/deep.md, /outside.md, /other/x.md.

const SNAPSHOTS = `${SPACE}/snapshots`

type Snapshot = {
  readonly id: string
  readonly space_id: string
  readonly name: string
  readonly file_count: number
  readonly changes_cursor: string
  readonly created_by_principal_id: string
  readonly created_at: string
}

type TreeNode = { readonly path: string; readonly name: string; readonly kind: string; readonly version_id?: string; readonly entry_id?: string }
type TreePage = { readonly data: readonly TreeNode[]; readonly next_cursor?: string; readonly changes_cursor: string }

let world: ReadWorld

// Originals go to the object store so that `content-url` has something to sign.
beforeEach(async () => { world = await openReadWorld({ captureOriginStore: "object" }) }, 120_000)
afterEach(async () => { await world.fixture.close() })

function carol(): string {
  return world.carol.token
}

async function create(name: string, token = world.admin.token, headers: Readonly<Record<string, string>> = {}): Promise<Snapshot> {
  return ok<Snapshot>(await send(world, "POST", SNAPSHOTS, { name }, token, headers), 201)
}

function readAt(path: string, snapshot: string, query = "", token = world.admin.token): Promise<Response> {
  return send(world, "GET", fileUrl(path, `&snapshot=${encodeURIComponent(snapshot)}${query}`), undefined, token)
}

async function textAt(path: string, snapshot: string, token = world.admin.token): Promise<string> {
  return (await ok<{ text: string }>(await readAt(path, snapshot, "&view=text", token))).text
}

async function treeAt(snapshot: string, query = "", token = world.admin.token): Promise<TreePage> {
  return ok<TreePage>(await send(world, "GET", `${TREE}?snapshot=${encodeURIComponent(snapshot)}${query}`, undefined, token))
}

async function versionOf(path: string): Promise<string> {
  return (await ok<{ latest_version_id: string }>(await world.files.get(path, "&view=meta"))).latest_version_id
}

test("view=text by snapshot takes offset and max_chars and windows the text of the pinned version", async () => {
  const before = await versionOf("/other/x.md")
  await create("v1")
  await world.files.write("/other/x.md", "changed after the snapshot")
  const read = await readAt("/other/x.md", "v1", "&view=text&offset=2&max_chars=100000")
  expect(await ok<unknown>(read)).toMatchObject({
    version_id: before, view: "text", text: "her",
    content_window: { offset: 2, returned_chars: 3, total_chars: 5, truncated: false },
  })
})

test("after files are edited, deleted and moved, reads by snapshot return the versions and paths of that moment while the live tree has changed", async () => {
  const before = await versionOf("/team/in.md")
  const snapshot = await create("v1")
  expect(snapshot).toMatchObject({ name: "v1", file_count: 4, created_by_principal_id: "principal-alice" })
  expect(snapshot.id).toMatch(/^snp_/u)

  await world.files.write("/team/in.md", "changed after the snapshot")
  expect((await send(world, "DELETE", fileUrl("/outside.md"))).status).toBe(200)
  await ok(await send(world, "POST", OPERATIONS, { operations: [{ op: "move", from: "/other/x.md", to: "/moved/x.md" }] }))

  // The name and the id refer to the same snapshot.
  for (const ref of ["v1", snapshot.id]) {
    expect(await textAt("/team/in.md", ref)).toContain("inside")
    expect(await textAt("/other/x.md", ref)).toBe("other")
  }
  const pinned = await readAt("/team/in.md", "v1", "&view=text")
  expect(pinned.headers.get("mirabase-version-id")).toBe(before)
  expect(pinned.headers.get("mirabase-snapshot-id")).toBe(snapshot.id)
  // A trashed file is still readable, original bytes included.
  const trashed = await readAt("/outside.md", "v1")
  expect(trashed.status).toBe(200)
  expect(await trashed.text()).toContain("outside")
  expect((await readAt("/moved/x.md", "v1")).status).toBe(404)
  // Case and full-width variants reach the same row.
  expect(await textAt("/TEAM/IN.md", "v1")).toContain("inside")

  const head = await send(world, "HEAD", fileUrl("/team/in.md", "&snapshot=v1"))
  expect(head.status).toBe(200)
  expect(head.headers.get("mirabase-version-id")).toBe(before)
  expect(Number(head.headers.get("content-length"))).toBeGreaterThan(0)

  const root = await treeAt("v1")
  expect(root.data.map((node) => [node.name, node.kind])).toEqual([["other", "dir"], ["outside.md", "file"], ["team", "dir"]])
  expect(root.changes_cursor).toBe(snapshot.changes_cursor)
  const all = await treeAt("v1", "&recursive=true")
  expect(all.data.filter((node) => node.kind === "file").map((node) => node.path).sort())
    .toEqual(["/other/x.md", "/outside.md", "/team/in.md", "/team/sub/deep.md"])
  expect(all.data.find((node) => node.path === "/team/in.md")?.version_id).toBe(before)
  const team = await treeAt("v1", "&path=/team")
  expect(team.data.map((node) => node.path)).toEqual(["/team/in.md", "/team/sub"])
  expect((await treeAt("v1", "&path=/team/in.md")).data.map((node) => node.path)).toEqual(["/team/in.md"])
  expect((await failureOf(await send(world, "GET", `${TREE}?snapshot=v1&path=/moved`))).status).toBe(404)

  // Pagination: one item per page gives the same result as one listing; a live tree cursor is not accepted here.
  const seen: string[] = []
  let cursor: string | undefined
  do {
    const page: TreePage = await treeAt("v1", `&recursive=true&limit=1${cursor === undefined ? "" : `&cursor=${encodeURIComponent(cursor)}`}`)
    seen.push(...page.data.map((node) => node.path))
    cursor = page.next_cursor
  } while (cursor !== undefined)
  expect(seen).toEqual(all.data.map((node) => node.path))
  const live = await ok<TreePage>(await send(world, "GET", `${TREE}?limit=1`))
  expect(await failureOf(await send(world, "GET", `${TREE}?snapshot=v1&cursor=${encodeURIComponent(live.next_cursor ?? "")}`)))
    .toMatchObject({ status: 422, field: "cursor" })

  // content-url signs the pinned version.
  const url = await ok<{ version_id: string }>(await send(world, "GET", fileUrl("/team/in.md", "&snapshot=v1", `${FILES}/content-url`)))
  expect(url.version_id).toBe(before)
  expect((await send(world, "GET", fileUrl("/outside.md", "&snapshot=v1", `${FILES}/content-url`))).status).toBe(200)

  expect(await ok<Snapshot>(await send(world, "GET", `/v2/snapshots/${snapshot.id}`))).toEqual(snapshot)
  expect((await ok<{ data: Snapshot[] }>(await send(world, "GET", SNAPSHOTS))).data).toEqual([snapshot])
})

test("changes_cursor passed to changes covers exactly the writes after the snapshot", async () => {
  await world.files.write("/team/in.md", "before the snapshot")
  const snapshot = await create("v1")
  expect(snapshot.changes_cursor).toBe(await changesCursor(world, world.admin.token))
  const later = await world.files.write("/team/later.md", "after")
  const page = await ok<ChangePage>(await send(world, "GET", `${CHANGES}?cursor=${encodeURIComponent(snapshot.changes_cursor)}`))
  expect(page.data.map((change) => change.entry_id)).toEqual([later.entry.id])
})

test("limits: a duplicate name, too many snapshots and too many files each return 409 and leave nothing behind", async () => {
  await create("v1")
  expect(await failureOf(await send(world, "POST", SNAPSHOTS, { name: "v1" })))
    .toMatchObject({ status: 409, code: "snapshot_name_taken", field: "name", action: "choose_another_name" })
  expect(await failureOf(await send(world, "POST", SNAPSHOTS, { name: "snp_looks_like_an_id" }))).toMatchObject({ status: 422 })

  const tight = world.fixture.appWithEnv({ ...ENV, MIRABASE_DEVELOPER_SPACE_SNAPSHOTS: "2", MIRABASE_DEVELOPER_SNAPSHOT_FILES: "3" })
  const post = (name: string) => Promise.resolve(tight.request(SNAPSHOTS, {
    method: "POST", headers: { authorization: `Bearer ${world.admin.token}`, "content-type": "application/json" }, body: JSON.stringify({ name }),
  }))
  expect(await failureOf(await post("big"))).toMatchObject({ status: 409, code: "snapshot_too_large", action: "review_usage" })
  expect((await world.fixture.admin.query("SELECT 1 FROM space_snapshots WHERE name = 'big'")).rows).toEqual([])
  expect((await world.fixture.admin.query("SELECT count(*)::int AS n FROM space_snapshot_files")).rows).toEqual([{ n: 4 }])
  expect((await send(world, "DELETE", fileUrl("/other/x.md"))).status).toBe(200)
  expect((await post("small")).status).toBe(201)
  expect(await failureOf(await post("third"))).toMatchObject({ status: 409, code: "too_many_snapshots", action: "delete_unused_snapshots" })

})

async function writesUsed(): Promise<number> {
  const rows = await world.fixture.admin.query<{ used: number }>(
    "SELECT COALESCE(sum(used), 0)::int AS used FROM api_usage_counters WHERE metric = 'writes'",
  )
  return rows.rows[0]?.used ?? 0
}

test("idempotency: the same key replays the same receipt and creates one snapshot; 1 write is counted and replays are not", async () => {
  const headers = { "idempotency-key": "snap-1" }
  const used = await writesUsed()
  const first = await create("v1", world.admin.token, headers)
  expect(await writesUsed()).toBe(used + 1)
  const again = await ok<Snapshot>(await send(world, "POST", SNAPSHOTS, { name: "v1" }, world.admin.token, headers), 201)
  expect(again).toEqual(first)
  expect(await writesUsed()).toBe(used + 1)
  expect((await world.fixture.admin.query("SELECT 1 FROM space_snapshots")).rows).toHaveLength(1)
  expect(await failureOf(await send(world, "POST", SNAPSHOTS, { name: "v2" }, world.admin.token, headers))).toMatchObject({ status: 409, code: "conflict" })
})

test("snapshot excludes branch and version; view=meta returns 422; an unknown snapshot returns 404", async () => {
  const snapshot = await create("v1")
  expect(await failureOf(await readAt("/team/in.md", "v1", "&branch=main")))
    .toMatchObject({ status: 422, field: "snapshot" })
  expect(await failureOf(await send(world, "GET", `${TREE}?snapshot=v1&branch=x`))).toMatchObject({ status: 422, field: "snapshot" })
  expect(await failureOf(await readAt("/team/in.md", "v1", `&version=${await versionOf("/team/in.md")}`)))
    .toMatchObject({ status: 422, field: "version" })
  expect(await failureOf(await readAt("/team/in.md", "v1", "&view=meta"))).toMatchObject({ status: 422, code: "view_not_available" })
  expect(await failureOf(await readAt("/team/in.md", "nope"))).toMatchObject({ status: 404, code: "snapshot_not_found", field: "snapshot" })
  expect(await failureOf(await readAt("/team/in.md", "snp_nope"))).toMatchObject({ status: 404, code: "snapshot_not_found" })
  expect(await failureOf(await send(world, "GET", "/v2/snapshots/snp_nope"))).toMatchObject({ status: 404, code: "snapshot_not_found" })
  expect(await failureOf(await send(world, "GET", fileUrl("/team/in.md", "&snapshot=v1&version=x", `${FILES}/content-url`))))
    .toMatchObject({ status: 422, field: "version" })
  expect(snapshot.space_id).toBe(SPACE.split("/").at(-1))
})

test("the read root is checked against ancestors at snapshot time: out of root is 404 and file_count counts only files in root", async () => {
  // A file moved into the root is still outside it in the snapshot. A file moved out is also checked against its
  // current node and is 404 as well.
  const snapshot = await create("v1")
  await ok(await send(world, "POST", OPERATIONS, { operations: [{ op: "move", from: "/outside.md", to: "/team/outside.md" }] }))
  await ok(await send(world, "POST", OPERATIONS, { operations: [{ op: "move", from: "/team/sub/deep.md", to: "/deep.md" }] }))

  expect((await failureOf(await send(world, "GET", `${TREE}?snapshot=v1`, undefined, carol()))).status).toBe(404)
  const team = await treeAt("v1", "&path=/team", carol())
  expect(team.data.map((node) => node.path)).toEqual(["/team/in.md", "/team/sub"])
  const all = await treeAt("v1", "&path=/team&recursive=true", carol())
  expect(all.data.map((node) => node.path)).toEqual(["/team/in.md", "/team/sub", "/team/sub/deep.md"])
  expect((await failureOf(await send(world, "GET", `${TREE}?snapshot=v1&path=/other`, undefined, carol()))).status).toBe(404)

  expect(await textAt("/team/in.md", "v1", carol())).toContain("inside")
  expect((await readAt("/outside.md", "v1", "", carol())).status).toBe(404)
  expect((await readAt("/team/sub/deep.md", "v1", "", carol())).status).toBe(404)
  expect((await send(world, "GET", fileUrl("/outside.md", "&snapshot=v1", `${FILES}/content-url`), undefined, carol())).status).toBe(404)

  expect((await ok<Snapshot>(await send(world, "GET", `/v2/snapshots/${snapshot.id}`, undefined, carol()))).file_count).toBe(2)
  expect((await ok<{ data: Snapshot[] }>(await send(world, "GET", SNAPSHOTS, undefined, carol()))).data.map((row) => row.file_count)).toEqual([2])
  // A member with a read root can create a snapshot; the receipt's file_count also counts only files in root.
  expect((await create("by-carol", carol())).file_count).toBe(2)
})

test("delete: allowed for the creator or the owner; another editor gets 403; a second delete returns 404", async () => {
  const mine = await create("by-carol", carol())
  const owners = await create("by-alice")
  expect(await failureOf(await send(world, "DELETE", `/v2/snapshots/${owners.id}`, undefined, carol())))
    .toMatchObject({ status: 403, code: "forbidden" })
  expect((await send(world, "DELETE", `/v2/snapshots/${mine.id}`)).status).toBe(204)
  expect((await send(world, "DELETE", `/v2/snapshots/${owners.id}`)).status).toBe(204)
  expect(await failureOf(await send(world, "DELETE", `/v2/snapshots/${owners.id}`))).toMatchObject({ status: 404, code: "snapshot_not_found" })
  expect((await world.fixture.admin.query("SELECT 1 FROM space_snapshots UNION ALL SELECT 1 FROM space_snapshot_files")).rows).toEqual([])
  const audit = await world.fixture.admin.query<{ action: string }>(
    "SELECT action FROM access_events WHERE action LIKE 'snapshot.%' AND action <> 'snapshot.read' ORDER BY created_at, id",
  )
  expect(audit.rows.map((row) => row.action)).toEqual(["snapshot.create", "snapshot.create", "snapshot.delete", "snapshot.delete"])
})

test("purge: the snapshot rows and paths are removed and file_count is unchanged", async () => {
  const id = await entryIdOf(world, "/outside.md")
  const snapshot = await create("v1")
  expect((await send(world, "POST", `/v2/entries/${id}/purge`)).status).toBe(202)
  await processUntilIdle(world.fixture.engine)
  const rows = await world.fixture.admin.query<{ path: string }>("SELECT path FROM space_snapshot_files WHERE entry_id = $1", [id])
  expect(rows.rows).toEqual([])
  expect((await readAt("/outside.md", "v1")).status).toBe(404)
  expect((await treeAt("v1")).data.map((node) => node.name)).toEqual(["other", "team"])
  expect((await ok<Snapshot>(await send(world, "GET", `/v2/snapshots/${snapshot.id}`))).file_count).toBe(4)
})

test("a purged entry is unreadable once the request commits: before the job runs, snapshot raw, text, content-url, tree and export manifest all omit it", async () => {
  const id = await entryIdOf(world, "/outside.md")
  await create("v1")
  expect((await readAt("/outside.md", "v1", "&view=raw")).status).toBe(200)
  expect((await send(world, "POST", `/v2/entries/${id}/purge`)).status).toBe(202)
  // The worker has not run: the purge job is queued and the versions and originals still exist.
  expect(await world.fixture.admin.query("SELECT 1 FROM jobs WHERE entry_id = $1 AND stage = 'purge' AND status = 'queued'", [id]))
    .toMatchObject({ rows: [{}] })
  expect((await world.fixture.admin.query("SELECT 1 FROM space_snapshot_files WHERE entry_id = $1", [id])).rows).toEqual([])
  for (const view of ["&view=raw", "&view=text"]) expect((await readAt("/outside.md", "v1", view)).status, view).toBe(404)
  const url = `${FILES}/content-url?path=${encodeURIComponent("/outside.md")}&snapshot=v1`
  expect((await send(world, "GET", url)).status).toBe(404)
  expect((await treeAt("v1")).data.map((node) => node.name)).toEqual(["other", "team"])
  const exported = await ok<{ job_id: string }>(await send(world, "POST", `${SPACE}/exports`, { snapshot: "v1" }), 202)
  expect(await world.fixture.admin.query<{ total: number }>("SELECT total_count AS total FROM tree_jobs WHERE id = $1", [exported.job_id]))
    .toMatchObject({ rows: [{ total: 3 }] })
})

test("a purge requested through another entry point, with snapshot rows not yet erased, is also hidden from snapshot reads, the tree and the export manifest", async () => {
  const id = await entryIdOf(world, "/outside.md")
  await create("v1")
  // A `/v1` purge and memory governance do not go through the `/v2` command: only the tombstone and the mode are set,
  // and snapshot rows are erased when the job finishes.
  await world.fixture.admin.query("UPDATE entries SET deleted = TRUE, deletion_mode = 'purge' WHERE id = $1", [id])
  expect((await world.fixture.admin.query("SELECT 1 FROM space_snapshot_files WHERE entry_id = $1", [id])).rows).toHaveLength(1)
  expect((await readAt("/outside.md", "v1", "&view=raw")).status).toBe(404)
  const url = `${FILES}/content-url?path=${encodeURIComponent("/outside.md")}&snapshot=v1`
  expect((await send(world, "GET", url)).status).toBe(404)
  expect((await treeAt("v1")).data.map((node) => node.name)).toEqual(["other", "team"])
  expect((await failureOf(await send(world, "GET", `${TREE}?snapshot=v1&path=${encodeURIComponent("/outside.md")}`))).status).toBe(404)
  const exported = await ok<{ job_id: string }>(await send(world, "POST", `${SPACE}/exports`, { snapshot: "v1" }), 202)
  expect(await world.fixture.admin.query<{ total: number }>("SELECT total_count AS total FROM tree_jobs WHERE id = $1", [exported.job_id]))
    .toMatchObject({ rows: [{ total: 3 }] })
  // A trashed entry (delete mode) is still readable: the check blocks only purge.
  const trashed = await entryIdOf(world, "/other/x.md")
  await world.fixture.admin.query("UPDATE entries SET deleted = TRUE, deletion_mode = 'delete' WHERE id = $1", [trashed])
  expect(await textAt("/other/x.md", "v1")).toBe("other")
})

test("a key narrowed to another Space gets 404 for create, list, read, delete and reads by snapshot; create needs knowledge:write", async () => {
  const snapshot = await create("v1")
  const narrowed = (await world.fixture.seedKey({ principalId: "principal-alice", allowedSpaceIds: ["col-elsewhere"] })).token
  for (const [method, path, body] of [
    ["POST", SNAPSHOTS, { name: "v2" }],
    ["GET", SNAPSHOTS, undefined],
    ["GET", `/v2/snapshots/${snapshot.id}`, undefined],
    ["DELETE", `/v2/snapshots/${snapshot.id}`, undefined],
    ["GET", `${TREE}?snapshot=${snapshot.id}`, undefined],
    ["GET", fileUrl("/team/in.md", `&snapshot=${snapshot.id}`), undefined],
  ] as const) {
    expect((await failureOf(await send(world, method, path, body, narrowed))).status, `${method} ${path}`).toBe(404)
  }
  const readOnly = (await world.fixture.seedKey({ principalId: "principal-alice", capabilities: ["knowledge:read"] })).token
  expect((await failureOf(await send(world, "POST", SNAPSHOTS, { name: "v2" }, readOnly))).status).toBe(403)
  expect((await failureOf(await send(world, "DELETE", `/v2/snapshots/${snapshot.id}`, undefined, readOnly))).status).toBe(403)
  expect((await ok<Snapshot>(await send(world, "GET", `/v2/snapshots/${snapshot.id}`, undefined, readOnly))).id).toBe(snapshot.id)
})

test("tenant deletion clears both tables", async () => {
  await create("v1")
  await createMirabaseTenantLifecyclePort(world.fixture.engine).deleteTenant({ tenantId: TREE_TENANT })
  await processPendingTenantDeletionCleanupForWorker(world.fixture.engine)
  for (const table of ["space_snapshots", "space_snapshot_files"]) {
    expect((await world.fixture.admin.query(`SELECT 1 FROM ${table}`)).rows).toEqual([])
  }
})
