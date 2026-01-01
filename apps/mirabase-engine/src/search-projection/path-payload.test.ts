import { afterEach, beforeEach, expect, test } from "vitest"

import { withEngineTenant } from "../engine.js"
import { restoreEntry } from "../entries/entries.js"
import { processUntilIdle } from "../ingest.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "../developer-api/api-key-test-support.js"
import { FILE_ENV, fileClient, type FileClient } from "../developer-api/file-test-support.js"
import { TREE_SPACE, TREE_TENANT } from "../developer-api/tree-test-support.js"
import { classifyProjectionDrift } from "./reconciliation.js"
import { scheduleProjectionRefresh } from "./refresh.js"

const OPERATIONS = `/v2/spaces/${TREE_SPACE}/tree/operations`

let fixture: ApiKeyFixture
let admin: SeededApiKey
let files: FileClient
let searchIndex: FakeSearchIndex
let centroids: FakeEntryCentroidIndex

beforeEach(async () => {
  searchIndex = new FakeSearchIndex()
  centroids = new FakeEntryCentroidIndex()
  fixture = await createApiKeyFixture({ engineEnv: FILE_ENV, searchIndex, entryCentroidIndex: centroids })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  admin = await fixture.seedKey({ principalId: "principal-alice" })
  files = fileClient(fixture.appWithEnv(FILE_ENV), () => admin.token)
})

afterEach(async () => { await fixture.close() })

const scoped = () => withEngineTenant(fixture.engine, TREE_TENANT)

async function operate(operations: readonly Record<string, unknown>[]): Promise<void> {
  const response = await fixture.appWithEnv(FILE_ENV).request(OPERATIONS, {
    method: "POST", headers: keyHeaders(admin.token), body: JSON.stringify({ operations }),
  })
  expect(response.status, await response.clone().text()).toBe(200)
}

async function nodeId(name: string): Promise<string> {
  const row = (await fixture.admin.query<{ readonly id: string }>("SELECT id FROM path_nodes WHERE name = $1", [name])).rows[0]
  if (row === undefined) throw new Error(`no node ${name}`)
  return row.id
}

async function pointOf(entryId: string) {
  const point = (await searchIndex.listPoints(TREE_TENANT)).find((candidate) => candidate.entryId === entryId)
  if (point === undefined) throw new Error(`no point for ${entryId}`)
  return point
}

async function centroidOf(entryId: string) {
  const point = (await centroids.listPoints(TREE_TENANT)).find((candidate) => candidate.entryId === entryId)
  if (point === undefined) throw new Error(`no centroid for ${entryId}`)
  return point
}

async function expectNoDrift(): Promise<void> {
  await processUntilIdle(fixture.engine)
  const drift = await classifyProjectionDrift(fixture.admin, searchIndex, TREE_TENANT)
  expect(drift).toMatchObject({ missing: 0, stale: 0, orphan: 0 })
}

async function published(path: string): Promise<string> {
  const write = await files.write(path, `${path} 的正文，足够切出一块\n`)
  await processUntilIdle(fixture.engine)
  return write.entry.id
}

test("a file in a subdirectory carries ancestor node ids on chunk and centroid, and a root file has no such key", async () => {
  const deep = await published("/a/b/deep.md")
  const root = await published("/root.md")
  const ancestors = [await nodeId("a"), await nodeId("b")]
  expect((await pointOf(deep)).filter.pathAncestors).toEqual(ancestors)
  expect((await centroidOf(deep)).filter.pathAncestors).toEqual(ancestors)
  expect(Object.keys((await pointOf(root)).filter)).not.toContain("pathAncestors")
  await expectNoDrift()
})

test("moving a directory refreshes the files in its subtree, bumps the projection version and leaves no drift", async () => {
  const one = await published("/a/b/one.md")
  const two = await published("/a/b/c/two.md")
  const other = await published("/z/other.md")
  const before = { one: (await pointOf(one)).projectionVersion, other: (await pointOf(other)).projectionVersion }
  await operate([{ op: "mkdir", path: "/x" }, { op: "move", from: "/a/b", to: "/x/b" }])
  await processUntilIdle(fixture.engine)

  const [x, b, c] = [await nodeId("x"), await nodeId("b"), await nodeId("c")]
  expect((await pointOf(one)).filter.pathAncestors).toEqual([x, b])
  expect((await pointOf(two)).filter.pathAncestors).toEqual([x, b, c])
  expect((await centroidOf(two)).filter.pathAncestors).toEqual([x, b, c])
  expect((await pointOf(one)).projectionVersion).toBeGreaterThan(before.one)
  expect((await pointOf(other)).projectionVersion).toBe(before.other)
  await expectNoDrift()
})

test("moving to the root removes the key instead of writing an empty array", async () => {
  const file = await published("/a/file.md")
  await operate([{ op: "move", from: "/a/file.md", to: "/file.md" }])
  await processUntilIdle(fixture.engine)
  expect(Object.keys((await pointOf(file)).filter)).not.toContain("pathAncestors")
  await expectNoDrift()
})

test("a rename does not refresh because the payload stores node ids", async () => {
  const file = await published("/a/file.md")
  const before = (await pointOf(file)).projectionVersion
  await operate([{ op: "move", from: "/a", to: "/renamed" }, { op: "move", from: "/renamed/file.md", to: "/renamed/name.md" }])
  await processUntilIdle(fixture.engine)
  expect((await pointOf(file)).projectionVersion).toBe(before)
  await expectNoDrift()
})

test("an unpublished file that is moved reads the new path at publish without an extra projection", async () => {
  const write = await files.write("/a/file.md", "还在路上的文件\n")
  await operate([{ op: "mkdir", path: "/x" }, { op: "move", from: "/a/file.md", to: "/x/file.md" }])
  await processUntilIdle(fixture.engine)
  expect((await pointOf(write.entry.id)).filter.pathAncestors).toEqual([await nodeId("x")])
  await expectNoDrift()
})

test("reattaching the path of an entry restored by id triggers a refresh", async () => {
  const file = await published("/a/file.md")
  expect((await files.remove("/a/file.md")).status).toBe(200)
  await operate([{ op: "delete", path: "/a", recursive: true }])
  await processUntilIdle(fixture.engine)
  await restoreEntry(scoped(), file)
  await processUntilIdle(fixture.engine)
  await operate([{ op: "restore", path: "/a/file.md" }])
  await processUntilIdle(fixture.engine)
  expect((await pointOf(file)).filter.pathAncestors).toEqual([await nodeId("a")])
  await expectNoDrift()
})

test("reconciliation detects path drift", async () => {
  const file = await published("/a/file.md")
  await fixture.admin.query("UPDATE path_nodes SET ancestor_ids = ARRAY['pnd_drifted'] WHERE entry_id = $1", [file])
  const drift = await classifyProjectionDrift(fixture.admin, searchIndex, TREE_TENANT)
  expect(drift.stale).toBeGreaterThan(0)
  expect(drift.affected.has(file)).toBe(true)
})

test("labels enter the payload, empty labels omit the key, and a change bumps the version", async () => {
  const file = await published("/label.md")
  expect(Object.keys((await pointOf(file)).filter)).not.toContain("labels")
  const before = (await pointOf(file)).projectionVersion
  const version = (await fixture.admin.query<{ readonly current_version_id: string }>(
    "UPDATE entries SET labels = ARRAY['status=draft'] WHERE id = $1 RETURNING current_version_id", [file],
  )).rows[0]?.current_version_id ?? ""
  await scoped().db.transaction((tx) => scheduleProjectionRefresh(tx, scoped(), { tenant: TREE_TENANT, entryId: file, versionId: version }))
  await processUntilIdle(fixture.engine)
  expect((await pointOf(file)).filter.labels).toEqual(["status=draft"])
  expect((await centroidOf(file)).filter.labels).toEqual(["status=draft"])
  expect((await pointOf(file)).projectionVersion).toBeGreaterThan(before)
  await expectNoDrift()
})
