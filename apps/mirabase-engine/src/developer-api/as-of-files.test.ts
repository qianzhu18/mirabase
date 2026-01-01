import { afterEach, beforeEach, describe, expect, test } from "vitest"

import { processUntilIdle } from "../ingest.js"
import { CHANGE_EVENT_RETENTION_DAYS } from "../lifecycle/change-event-retention.js"
import { AS_OF_HISTORY_DAYS } from "../paths/as-of.js"
import { fileUrl } from "./file-test-support.js"
import { OPERATIONS, SPACE, TREE, entryIdOf, openReadWorld, send, type ReadWorld } from "./read-root-test-support.js"
import { TREE_SPACE, TREE_TENANT } from "./tree-test-support.js"
import { failureOf, ok } from "./write-root-test-support.js"

// Reads at a moment (`as_of`) of files and the tree. Fixture in `read-root-test-support.ts`: alice owns the Space and
// carol is an editor with read root `/team`. Four files: /team/in.md, /team/sub/deep.md, /outside.md, /other/x.md.
// Moments are read from the database clock between writes, so they order exactly against the change events.

type TreeNode = { readonly path: string; readonly kind: string; readonly version_id?: string; readonly entry_id?: string }
type TreePage = {
  readonly data: readonly TreeNode[]
  readonly changes_cursor: string
  readonly next_cursor?: string
  readonly as_of: { readonly time: string; readonly complete: boolean; readonly unresolved_entries: number }
}

let world: ReadWorld

beforeEach(async () => { world = await openReadWorld({ captureOriginStore: "object" }) }, 120_000)
afterEach(async () => { await world.fixture.close() })

/** The database clock now, as an RFC 3339 instant with microseconds. */
async function moment(): Promise<string> {
  const row = (await world.fixture.admin.query<{ readonly at: string }>(
    `SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at`,
  )).rows[0]
  if (row === undefined) throw new Error("no clock")
  return row.at
}

function at(path: string, asOf: string, query = "", token = world.admin.token): Promise<Response> {
  return send(world, "GET", fileUrl(path, `&as_of=${encodeURIComponent(asOf)}${query}`), undefined, token)
}

async function textAt(path: string, asOf: string, token = world.admin.token): Promise<string> {
  return (await ok<{ text: string }>(await at(path, asOf, "&view=text", token))).text
}

async function treeAt(asOf: string, query = "", token = world.admin.token): Promise<TreePage> {
  return ok<TreePage>(await send(world, "GET", `${TREE}?as_of=${encodeURIComponent(asOf)}${query}`, undefined, token))
}

async function versionOf(path: string): Promise<string> {
  return (await ok<{ latest_version_id: string }>(await world.files.get(path, "&view=meta"))).latest_version_id
}

async function move(from: string, to: string): Promise<void> {
  await ok(await send(world, "POST", OPERATIONS, { operations: [{ op: "move", from, to }] }))
}

/** Sweeps every change event written before `before`, as the retention would for events older than 90 days. */
async function sweepEventsBefore(before: string): Promise<void> {
  await world.fixture.admin.query(
    "DELETE FROM space_change_events WHERE tenant = $1 AND space_id = $2 AND created_at <= $3::timestamptz",
    [TREE_TENANT, TREE_SPACE, before],
  )
}

test("the history window is the change feed's retention", () => {
  expect(AS_OF_HISTORY_DAYS).toBe(CHANGE_EVENT_RETENTION_DAYS)
})

describe("a file at a moment", () => {
  test("after an edit, a move, a delete and a restore, each moment reads the version and path it had", async () => {
    const first = await versionOf("/team/in.md")
    const t0 = await moment()
    const edited = await world.files.write("/team/in.md", "second wording")
    const t1 = await moment()
    await move("/team/in.md", "/team/renamed.md")
    const t2 = await moment()
    const id = await entryIdOf(world, "/team/renamed.md")
    expect((await send(world, "DELETE", fileUrl("/team/renamed.md"))).status).toBe(200)
    const t3 = await moment()

    // In the trash now: nothing of it is readable at any moment (what cannot be read now cannot be read in the past).
    for (const [path, moment_] of [["/team/in.md", t0], ["/team/in.md", t1], ["/team/renamed.md", t2]] as const) {
      expect(await failureOf(await at(path, moment_))).toMatchObject({ status: 404, code: "not_found" })
    }

    await ok(await send(world, "POST", `/v2/entries/${id}/restore`))
    const t4 = await moment()

    expect(await textAt("/team/in.md", t0)).toContain("inside")
    expect(await textAt("/team/in.md", t1)).toBe("second wording")
    const pinned = await at("/team/in.md", t0)
    expect(pinned.status).toBe(200)
    expect(pinned.headers.get("mirabase-version-id")).toBe(first)
    expect(pinned.headers.get("mirabase-path")).toBe("/team/in.md")
    expect(pinned.headers.get("mirabase-as-of")).toBe(new Date(t0).toISOString())
    expect(await pinned.text()).toContain("inside")
    // Before the move the new name did not exist; after it the old one does not.
    expect((await at("/team/renamed.md", t1)).status).toBe(404)
    expect((await at("/team/in.md", t2)).status).toBe(404)
    expect(await textAt("/team/renamed.md", t2)).toBe("second wording")
    // While it was in the trash it was at no path.
    expect((await at("/team/renamed.md", t3)).status).toBe(404)
    expect(await textAt("/team/renamed.md", t4)).toBe("second wording")
    // Case and full-width spellings reach the same file.
    expect(await textAt("/TEAM/IN.md", t0)).toContain("inside")

    const head = await send(world, "HEAD", fileUrl("/team/in.md", `&as_of=${encodeURIComponent(t1)}`))
    expect(head.status).toBe(200)
    expect(head.headers.get("mirabase-version-id")).toBe(edited.version_id)
    expect(Number(head.headers.get("content-length"))).toBe("second wording".length)

    const signed = await ok<{ url: string; version_id: string }>(
      await send(world, "GET", `${SPACE}/files/content-url?path=${encodeURIComponent("/team/in.md")}&as_of=${encodeURIComponent(t0)}`))
    expect(signed.version_id).toBe(first)
  })

  test("view=text at a moment takes offset and max_chars and windows the text of that moment's version", async () => {
    const written = await world.files.write("/notes/window.md", "one two three")
    const t1 = await moment()
    await world.files.write("/notes/window.md", "a later wording")
    expect(await ok<unknown>(await at("/notes/window.md", t1, "&view=text&offset=4&max_chars=100000"))).toMatchObject({
      version_id: written.version_id, view: "text", text: "two three",
      content_window: { offset: 4, returned_chars: 9, total_chars: 13, truncated: false },
    })
  })

  test("by entry id the version of the moment is read, for any moment, and a moment before the entry existed is 404", async () => {
    const before = await moment()
    const written = await world.files.write("/notes/new.md", "one")
    const t1 = await moment()
    await world.files.write("/notes/new.md", "two")
    const id = written.entry.id
    const read = await send(world, "GET", `/v2/entries/${id}/content?view=text&as_of=${encodeURIComponent(t1)}`)
    expect((await ok<{ text: string; version_id: string }>(read))).toMatchObject({ text: "one", version_id: written.version_id })
    expect(read.headers.get("mirabase-as-of")).toBe(new Date(t1).toISOString())
    expect(await failureOf(await send(world, "GET", `/v2/entries/${id}/content?as_of=${encodeURIComponent(before)}`)))
      .toMatchObject({ status: 404, code: "not_found" })
    // Versions are never swept, so by id there is no lower bound: years before this entry is simply "did not exist".
    expect((await send(world, "GET", `/v2/entries/${id}/content?as_of=2020-01-01T00:00:00Z`)).status).toBe(404)
    const signed = await ok<{ version_id: string }>(await send(world, "GET", `/v2/entries/${id}/content-url?as_of=${encodeURIComponent(t1)}`))
    expect(signed.version_id).toBe(written.version_id)
  })

  test("a version's created_at as the versions list gives it, echoed back as as_of, reads that version", async () => {
    const first = await world.files.write("/notes/echo.md", "one")
    await new Promise((resolve) => { setTimeout(resolve, 5) })
    const second = await world.files.write("/notes/echo.md", "two")
    const id = first.entry.id
    const listed = await ok<{ data: readonly { id: string; created_at: string }[] }>(await send(world, "GET", `/v2/entries/${id}/versions`))
    const listedAt = (version: string): string => listed.data.find((item) => item.id === version)?.created_at ?? ""
    const [t1, t2] = [listedAt(first.version_id), listedAt(second.version_id)]
    // The list gives milliseconds; the row keeps microseconds.
    expect(t1).toMatch(/\.\d{3}Z$/u)
    const byId = (asOf: string): Promise<Response> => send(world, "GET", `/v2/entries/${id}/content?view=text&as_of=${encodeURIComponent(asOf)}`)
    for (const [asOf, version, text] of [[t1, first.version_id, "one"], [t2, second.version_id, "two"]] as const) {
      expect(await ok<{ text: string; version_id: string }>(await byId(asOf)), asOf).toMatchObject({ text, version_id: version })
      expect((await at("/notes/echo.md", asOf)).headers.get("mirabase-version-id"), asOf).toBe(version)
      // The same instant with another offset is the same millisecond.
      const shifted = new Date(asOf).toISOString().replace("Z", "+00:00")
      expect((await ok<{ version_id: string }>(await byId(shifted))).version_id).toBe(version)
    }
    // One millisecond earlier is before the version.
    const earlier = (asOf: string): string => new Date(Date.parse(asOf) - 1).toISOString()
    expect(await failureOf(await byId(earlier(t1)))).toMatchObject({ status: 404, code: "not_found" })
    expect((await ok<{ version_id: string }>(await byId(earlier(t2)))).version_id).toBe(first.version_id)
  })

  test("a moment with microseconds stays exact: the row's own instant reads it, one microsecond before does not", async () => {
    const first = await world.files.write("/notes/exact.md", "one")
    await new Promise((resolve) => { setTimeout(resolve, 5) })
    const second = await world.files.write("/notes/exact.md", "two")
    const stored = async (version: string, shift: string): Promise<string> => (await world.fixture.admin.query<{ readonly at: string }>(
      `SELECT to_char((created_at + $2::interval) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at FROM versions WHERE id = $1`,
      [version, shift],
    )).rows[0]?.at ?? ""
    const byId = async (asOf: string): Promise<Response> =>
      send(world, "GET", `/v2/entries/${first.entry.id}/content?view=text&as_of=${encodeURIComponent(asOf)}`)
    expect((await ok<{ version_id: string }>(await byId(await stored(second.version_id, "0")))).version_id).toBe(second.version_id)
    expect((await ok<{ version_id: string }>(await byId(await stored(second.version_id, "-1 microsecond")))).version_id).toBe(first.version_id)
    expect(await failureOf(await byId(await stored(first.version_id, "-1 microsecond")))).toMatchObject({ status: 404, code: "not_found" })
  })

  test("a held proposal and a discarded edit are not versions of any moment", async () => {
    const first = await versionOf("/team/in.md")
    const id = await entryIdOf(world, "/team/in.md")
    await world.fixture.admin.query(
      `INSERT INTO versions (id, entry_id, status, index_state) VALUES ('ver-held', $1, 'accepted', 'held'), ('ver-dropped', $1, 'discarded', 'indexed')`,
      [id],
    )
    const later = await moment()
    expect((await at("/team/in.md", later)).headers.get("mirabase-version-id")).toBe(first)
  })
})

describe("what the history can and cannot derive", () => {
  test("a file untouched within the retention is where it is now; one edited or deleted since keeps its path", async () => {
    const first = await versionOf("/team/in.md")
    const t0 = await moment()
    // Everything up to here is older than the retention: the creates are swept.
    await sweepEventsBefore(t0)
    await world.files.write("/team/in.md", "edited after the sweep")
    expect((await send(world, "DELETE", fileUrl("/other/x.md"))).status).toBe(200)
    const otherId = (await world.fixture.admin.query<{ id: string }>(
      "SELECT entry_id AS id FROM path_tombstones WHERE tenant = $1 AND path = '/other/x.md'", [TREE_TENANT])).rows[0]?.id ?? ""

    // No event at all: untouched.
    expect(await textAt("/team/sub/deep.md", t0)).toBe("deep")
    // First event after the moment is an update: same path, the version before it.
    expect((await at("/team/in.md", t0)).headers.get("mirabase-version-id")).toBe(first)
    // First event after the moment is a delete: it was at the removed path (readable again once restored).
    expect((await at("/other/x.md", t0)).status).toBe(404)
    await ok(await send(world, "POST", `/v2/entries/${otherId}/restore`))
    expect(await textAt("/other/x.md", t0)).toBe("other")
    expect((await treeAt(t0, "&recursive=true")).as_of).toMatchObject({ complete: true, unresolved_entries: 0 })
  })

  test("a file moved since, with no earlier event on record, is reported as unresolved instead of being placed by guessing", async () => {
    const t0 = await moment()
    await sweepEventsBefore(t0)
    await move("/outside.md", "/renamed-outside.md")
    const id = await entryIdOf(world, "/renamed-outside.md")

    // Neither the old nor the new path can be confirmed for that moment: both are depth-1 paths.
    expect(await failureOf(await at("/outside.md", t0))).toMatchObject({ status: 409, code: "as_of_unresolved", field: "path" })
    expect(await failureOf(await at("/renamed-outside.md", t0))).toMatchObject({ status: 409, code: "as_of_unresolved" })
    // A path of another depth cannot have been this file (its ancestors before the move are on record): plain 404.
    expect(await failureOf(await at("/team/nothing.md", t0))).toMatchObject({ status: 404, code: "not_found" })
    // A path that resolves is unaffected.
    expect(await textAt("/other/x.md", t0)).toBe("other")
    // By id the content of the moment is still readable.
    expect((await send(world, "GET", `/v2/entries/${id}/content?as_of=${encodeURIComponent(t0)}`)).status).toBe(200)

    const tree = await treeAt(t0, "&recursive=true")
    expect(tree.as_of).toMatchObject({ complete: false, unresolved_entries: 1 })
    expect(tree.data.map((node) => node.path)).not.toContain("/outside.md")
    expect(tree.data.map((node) => node.path)).not.toContain("/renamed-outside.md")

    // carol cannot read that entry: for her nothing is unresolved, and the miss is a plain 404.
    expect(await failureOf(await at("/outside.md", t0, "", world.carol.token))).toMatchObject({ status: 404, code: "not_found" })
    expect((await treeAt(t0, `&path=${encodeURIComponent("/team")}`, world.carol.token)).as_of).toMatchObject({ complete: true })
  })

  test("with an unresolved file in the Space, a path that held a now-unreadable entry answers exactly like an empty path", async () => {
    const t0 = await moment()
    await sweepEventsBefore(t0)
    // One readable file becomes unresolved at t0 (depth 2), so a miss at depth 2 is 409 for the owner.
    await move("/team/in.md", "/team/renamed.md")
    const empty = await failureOf(await at("/other/never-existed.md", t0))
    expect(empty).toMatchObject({ status: 409, code: "as_of_unresolved" })
    // /other/x.md was there at t0. In the trash, then purge-requested, then purged: the probe must not differ from
    // the empty path at any stage, or the difference would confirm the name.
    const id = await entryIdOf(world, "/other/x.md")
    expect((await send(world, "DELETE", fileUrl("/other/x.md"))).status).toBe(200)
    expect(await failureOf(await at("/other/x.md", t0))).toEqual(empty)
    expect((await send(world, "POST", `/v2/entries/${id}/purge`)).status).toBe(202)
    expect(await failureOf(await at("/other/x.md", t0))).toEqual(empty)
    await processUntilIdle(world.fixture.engine)
    expect(await failureOf(await at("/other/x.md", t0))).toEqual(empty)
    // For carol nothing she can read is unresolved under /other: both are the same 404.
    expect(await failureOf(await at("/other/x.md", t0, "", world.carol.token)))
      .toEqual(await failureOf(await at("/other/never-existed.md", t0, "", world.carol.token)))
  })

  test("a moment older than the feed's retention, or in the future, is refused; by path nothing is answered from an incomplete history", async () => {
    const old = new Date(Date.now() - (AS_OF_HISTORY_DAYS + 1) * 86_400_000).toISOString()
    expect(await failureOf(await at("/team/in.md", old))).toMatchObject({ status: 422, code: "as_of_out_of_range", field: "as_of" })
    expect(await failureOf(await send(world, "GET", `${TREE}?as_of=${encodeURIComponent(old)}`)))
      .toMatchObject({ status: 422, code: "as_of_out_of_range" })
    const future = new Date(Date.now() + 3_600_000).toISOString()
    expect(await failureOf(await at("/team/in.md", future))).toMatchObject({ status: 422, code: "as_of_out_of_range" })
    for (const bad of ["yesterday", "2026-11-20", "2026-11-20T08:00:00"]) {
      expect(await failureOf(await at("/team/in.md", bad))).toMatchObject({ status: 422, code: "validation_error", field: "as_of" })
    }
    // Instants PostgreSQL would not take as written (year 0, a 23-hour offset) are refused or normalised, never a 500.
    const id = await entryIdOf(world, "/team/in.md")
    for (const odd of ["0000-01-01T00:00:00Z", "1969-12-31T23:59:59Z"]) {
      expect(await failureOf(await send(world, "GET", `/v2/entries/${id}/content?as_of=${encodeURIComponent(odd)}`)))
        .toMatchObject({ status: 422, field: "as_of" })
    }
    // The instant below is cut to whole seconds, so it can be up to a second in the past: wait until that is still after
    // the file was written (it was written a few hundred milliseconds ago; without the wait this read was a 404
    // whenever both fell in the same second).
    await new Promise((resolve) => setTimeout(resolve, 1_100))
    const offset = `${new Date(Date.now() + 23 * 3_600_000).toISOString().slice(0, 19)}+23:00`
    expect((await send(world, "GET", `/v2/entries/${id}/content?as_of=${encodeURIComponent(offset)}`)).status).toBe(200)
  })

  test("as_of pins the version itself: version, branch, snapshot and view=meta are refused", async () => {
    const now = await moment()
    const version = await versionOf("/team/in.md")
    for (const extra of [`&version=${version}`, "&branch=draft", "&snapshot=v1"]) {
      expect(await failureOf(await at("/team/in.md", now, extra))).toMatchObject({ status: 422, code: "validation_error", field: "as_of" })
    }
    expect(await failureOf(await at("/team/in.md", now, "&view=meta"))).toMatchObject({ status: 422, code: "view_not_available" })
    expect(await failureOf(await send(world, "GET", `${TREE}?as_of=${encodeURIComponent(now)}&snapshot=v1`)))
      .toMatchObject({ status: 422, code: "validation_error" })
    // The memory index is a view of the present.
    expect((await at("/.mirabase/memory/MEMORY.md", now)).status).toBe(422)
  })
})

describe("the tree at a moment", () => {
  test("lists the files and versions of the moment; later writes, moves and deletes are absent", async () => {
    const first = await versionOf("/team/in.md")
    const t0 = await moment()
    await world.files.write("/team/in.md", "changed")
    await world.files.write("/team/added.md", "added later")
    await move("/other/x.md", "/moved/x.md")
    expect((await send(world, "DELETE", fileUrl("/team/sub/deep.md"))).status).toBe(200)

    const all = await treeAt(t0, "&recursive=true")
    expect(all.as_of).toMatchObject({ time: new Date(t0).toISOString(), complete: true })
    // The cursor is the feed's position at the moment: reading from it returns exactly what happened since.
    const since = await ok<{ data: readonly { op: string; path?: string }[] }>(
      await send(world, "GET", `${SPACE}/changes?cursor=${encodeURIComponent(all.changes_cursor)}`))
    expect(since.data.map((change) => `${change.op} ${change.path ?? ""}`)).toEqual([
      "update /team/in.md", "create /team/added.md", "move /moved/x.md", "delete /team/sub/deep.md",
    ])
    expect(all.data.map((node) => `${node.kind} ${node.path}`)).toEqual([
      "dir /other", "file /other/x.md", "file /outside.md", "dir /team", "file /team/in.md",
    ])
    expect(all.data.find((node) => node.path === "/team/in.md")?.version_id).toBe(first)
    // /team/sub/deep.md is in the trash now, so it is not listed for any moment, and its directory with it.
    expect(all.data.map((node) => node.path)).not.toContain("/team/sub/deep.md")

    const root = await treeAt(t0)
    expect(root.data.map((node) => `${node.kind} ${node.path}`)).toEqual(["dir /other", "file /outside.md", "dir /team"])
    const single = await treeAt(t0, `&path=${encodeURIComponent("/team/in.md")}`)
    expect(single.data).toHaveLength(1)
    expect((await send(world, "GET", `${TREE}?as_of=${encodeURIComponent(t0)}&path=${encodeURIComponent("/moved")}`)).status).toBe(404)

    // Paging walks the same listing.
    const one = await treeAt(t0, "&recursive=true&limit=2")
    expect(one.data).toHaveLength(2)
    const two = await treeAt(t0, `&recursive=true&limit=2&cursor=${encodeURIComponent(one.next_cursor ?? "")}`)
    expect([...one.data, ...two.data].map((node) => node.path)).toEqual(all.data.slice(0, 4).map((node) => node.path))
    expect(await failureOf(await send(world, "GET", `${TREE}?as_of=${encodeURIComponent(t0)}&cursor=c.YQ`)))
      .toMatchObject({ status: 422, code: "validation_error", field: "cursor" })
  })
})

describe("permissions are those of now", () => {
  test("a member with a read root reads only what was under the root then and is under it now", async () => {
    const t0 = await moment()
    // Moved out of the root after the moment: was readable then, is not now.
    await move("/team/in.md", "/outside-now.md")
    // Moved into the root after the moment: is readable now, was outside then.
    await move("/outside.md", "/team/inside-now.md")
    const t1 = await moment()
    const carol = world.carol.token

    expect(await failureOf(await at("/team/in.md", t0, "", carol))).toMatchObject({ status: 404, code: "not_found" })
    expect(await failureOf(await at("/outside.md", t0, "", carol))).toMatchObject({ status: 404, code: "not_found" })
    expect(await failureOf(await at("/other/x.md", t0, "", carol))).toMatchObject({ status: 404, code: "not_found" })
    expect(await textAt("/team/sub/deep.md", t0, carol)).toBe("deep")
    expect(await textAt("/team/inside-now.md", t1, carol)).toContain("outside")
    // The owner reads all of them.
    expect(await textAt("/team/in.md", t0)).toContain("inside")
    expect(await textAt("/outside.md", t0)).toContain("outside")

    // The Space root is not listed for her, as on the live tree; under the root she sees what was and is hers.
    expect((await send(world, "GET", `${TREE}?as_of=${encodeURIComponent(t0)}`, undefined, carol)).status).toBe(404)
    const team = await treeAt(t0, `&path=${encodeURIComponent("/team")}&recursive=true`, carol)
    expect(team.data.map((node) => node.path)).toEqual(["/team/sub", "/team/sub/deep.md"])
    // The feed's position at a moment counts writes outside her root; she gets the head, whatever the moment.
    const head = (await ok<{ cursor: string }>(await send(world, "GET", `${SPACE}/changes`, undefined, carol))).cursor
    expect(team.changes_cursor).toBe(head)
    expect((await treeAt(t1, `&path=${encodeURIComponent("/team")}`, carol)).changes_cursor).toBe(head)
    expect((await treeAt(t0)).changes_cursor).not.toBe(head)
    expect((await send(world, "GET", `${TREE}?as_of=${encodeURIComponent(t0)}&path=${encodeURIComponent("/other")}`, undefined, carol)).status).toBe(404)
    // By id the entry outside her root is as invisible as without as_of.
    const outside = await entryIdOf(world, "/outside-now.md")
    expect((await send(world, "GET", `/v2/entries/${outside}/content?as_of=${encodeURIComponent(t0)}`, undefined, carol)).status).toBe(404)
  })

  test("a key narrowed to another Space, a key without knowledge:read and a stranger read nothing", async () => {
    const t0 = await moment()
    const id = await entryIdOf(world, "/team/in.md")
    await world.fixture.admin.query(
      "INSERT INTO collections (id, tenant, name, owner_principal_id) VALUES ('col-elsewhere', $1, 'elsewhere', 'principal-alice') ON CONFLICT DO NOTHING",
      [TREE_TENANT],
    ).catch(() => undefined)
    const narrowed = await world.fixture.seedKey({ principalId: "principal-alice", allowedSpaceIds: ["col-elsewhere"] })
    const writeOnly = await world.fixture.seedKey({ principalId: "principal-alice", capabilities: ["knowledge:write"] })
    const urls = [
      fileUrl("/team/in.md", `&as_of=${encodeURIComponent(t0)}`),
      `${TREE}?as_of=${encodeURIComponent(t0)}`,
      `/v2/entries/${id}/content?as_of=${encodeURIComponent(t0)}`,
      `/v2/entries/${id}/content-url?as_of=${encodeURIComponent(t0)}`,
    ]
    for (const url of urls) {
      expect((await send(world, "GET", url, undefined, narrowed.token)).status, url).toBe(404)
      expect((await send(world, "GET", url, undefined, writeOnly.token)).status, url).toBe(403)
    }
  })

  test("a purged entry is unreadable at every moment from the purge request on, before the job runs and after", async () => {
    const t0 = await moment()
    const id = await entryIdOf(world, "/outside.md")
    expect((await send(world, "DELETE", fileUrl("/outside.md"))).status).toBe(200)
    expect((await send(world, "POST", `/v2/entries/${id}/purge`)).status).toBe(202)
    const reads = async (): Promise<readonly number[]> => [
      (await at("/outside.md", t0)).status,
      (await at("/outside.md", t0, "&view=text")).status,
      (await send(world, "GET", `/v2/entries/${id}/content?as_of=${encodeURIComponent(t0)}`)).status,
      (await send(world, "GET", `/v2/entries/${id}/content-url?as_of=${encodeURIComponent(t0)}`)).status,
      (await send(world, "GET", `${SPACE}/files/content-url?path=${encodeURIComponent("/outside.md")}&as_of=${encodeURIComponent(t0)}`)).status,
    ]
    expect(await reads()).toEqual([404, 404, 404, 404, 404])
    expect((await treeAt(t0, "&recursive=true")).data.map((node) => node.path)).not.toContain("/outside.md")
    await processUntilIdle(world.fixture.engine)
    expect(await reads()).toEqual([404, 404, 404, 404, 404])
    const tree = await treeAt(t0, "&recursive=true")
    expect(tree.data.map((node) => node.path)).not.toContain("/outside.md")
    expect(tree.as_of.complete).toBe(true)
  })

  test("a purge requested through another entry point is hidden too", async () => {
    const t0 = await moment()
    const id = await entryIdOf(world, "/outside.md")
    await world.fixture.admin.query("UPDATE entries SET deleted = TRUE, deletion_mode = 'purge' WHERE id = $1", [id])
    expect((await at("/outside.md", t0)).status).toBe(404)
    expect((await send(world, "GET", `/v2/entries/${id}/content?as_of=${encodeURIComponent(t0)}`)).status).toBe(404)
    expect((await treeAt(t0, "&recursive=true")).data.map((node) => node.path)).not.toContain("/outside.md")
  })
})
