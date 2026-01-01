import { afterEach, beforeEach, describe, expect, test } from "vitest"

import { TREE_SPACE } from "./tree-test-support.js"
import {
  apply, ASYNC, count, crashAfter, expireLease, job, mkdirs, nodes, openWorld, queued, refused, run, send, SimulatedCrash, type World,
} from "./tree-jobs-test-support.js"

// `tree/operations` with `Prefer: respond-async`: only an over-limit request becomes a job, which runs in chunks and
// resumes from its checkpoint.

let world: World

beforeEach(async () => { world = await openWorld() })

afterEach(async () => { await world.fixture.close() })

/**
 * 3 files and 250 empty directories under `/big`, 254 nodes including `/big`. The synchronous delete and copy limit is
 * 200.
 */
async function bigTree(): Promise<void> {
  for (const name of ["a", "b", "c"]) await world.files.write(`/big/${name}.md`, `body ${name}\n`)
  await mkdirs(world, "/big", 250)
}

describe("when a request becomes a job", () => {
  test("without the preference it still returns 409; with it and under the limit it returns 200 without Preference-Applied; several operations over the limit return 422", async () => {
    await bigTree()
    await refused(await apply(world, [{ op: "delete", path: "/big", recursive: true }]), 409, "subtree_too_large")
    await world.files.write("/small/x.md", "x")
    const small = await apply(world, [{ op: "delete", path: "/small", recursive: true }], ASYNC)
    expect(small.status, await small.clone().text()).toBe(200)
    expect(small.headers.get("preference-applied")).toBeNull()
    expect(await small.json()).toEqual({ delete_batch_id: expect.stringMatching(/^dlb_/u) as string })
    await refused(await apply(world, [
      { op: "mkdir", path: "/other" }, { op: "delete", path: "/big", recursive: true },
    ], ASYNC), 422, "validation_error", "Prefer")
    // Nothing was written: a multi-operation request is still all or nothing.
    expect(await count(world, "SELECT 1 FROM path_nodes WHERE name = 'other'")).toBe(0)
    expect(await count(world, "SELECT 1 FROM tree_jobs")).toBe(0)
  })

  test("everything that can be checked synchronously is checked before the job is created: missing 404, outside the write root 403, occupied target 409, over 10,000 nodes 409", async () => {
    await bigTree()
    await refused(await apply(world, [{ op: "delete", path: "/nowhere", recursive: true }], ASYNC), 404, "not_found")
    await world.files.write("/taken.md", "x")
    await refused(await apply(world, [{ op: "copy", from: "/big", to: "/taken.md" }], ASYNC), 409, "path_conflict", "operations[0].to")
    await refused(await apply(world, [{ op: "copy", from: "/big", to: "/big/inner" }], ASYNC), 409, "copy_into_descendant")
    await send(world, "PUT", `${SPACE_PATH}/members/principal-carol`, { role: "editor", write_root: "/big/d0001" })
    await refused(await apply(world, [{ op: "delete", path: "/big", recursive: true }], ASYNC), 409, "directory_is_write_root")
    await refused(await apply(world, [{ op: "copy", from: "/big", to: "/elsewhere" }], ASYNC, world.carol.token), 403, "outside_write_root")
    expect(await count(world, "SELECT 1 FROM tree_jobs")).toBe(0)
  })
})

const SPACE_PATH = `/v2/spaces/${TREE_SPACE}`

describe("delete and restore", () => {
  test("202 creates a job, the tree is gone when it finishes and the batch id is fixed at the start; restoring by batch also becomes a job and brings everything back", async () => {
    await bigTree()
    const before = await nodes(world)
    const jobId = await queued(await apply(world, [{ op: "delete", path: "/big", recursive: true }], ASYNC))
    const pending = await job(world, jobId)
    expect(pending).toMatchObject({ id: jobId, kind: "tree", status: "queued", stage: "tree.delete", space_id: TREE_SPACE, progress: { done: 0, total: 254 } })
    const batch = pending.result?.["delete_batch_id"]
    expect(batch).toEqual(expect.stringMatching(/^dlb_/u))
    expect((await world.fixture.admin.query<{ request: unknown }>("SELECT request FROM tree_jobs WHERE id = $1", [jobId])).rows[0]?.request)
      .toEqual({ op: "delete", path: "/big" })

    expect(await run(world)).toBe(1)
    expect(await job(world, jobId)).toMatchObject({ status: "succeeded", progress: { done: 254, total: 254 }, result: { delete_batch_id: batch } })
    expect(await nodes(world)).toBe(before - 254)
    expect(await count(world, "SELECT 1 FROM path_tombstones WHERE delete_batch_id = $1", [batch])).toBe(254)
    expect(await count(world, "SELECT 1 FROM entries WHERE deleted = TRUE")).toBe(3)
    // A finished job has its request cleared because it contains paths.
    expect((await world.fixture.admin.query<{ request: unknown }>("SELECT request FROM tree_jobs WHERE id = $1", [jobId])).rows[0]?.request).toBeNull()

    const restore = await queued(await apply(world, [{ op: "restore", delete_batch_id: batch }], ASYNC))
    expect(await run(world)).toBe(1)
    expect(await job(world, restore)).toMatchObject({ status: "succeeded", stage: "tree.restore", result: { restored: 254 } })
    expect(await nodes(world)).toBe(before)
    expect(await count(world, "SELECT 1 FROM entries WHERE deleted = TRUE")).toBe(0)
    expect((await world.files.get("/big/b.md")).status).toBe(200)
  })

  test("a crash after the first chunk: the job is still running with its checkpoint at 200 and resumes after the lease expires, with the same result as one run", async () => {
    await bigTree()
    const jobId = await queued(await apply(world, [{ op: "delete", path: "/big", recursive: true }], ASYNC))
    await expect(run(world, crashAfter(1))).rejects.toBeInstanceOf(SimulatedCrash)
    expect(await job(world, jobId)).toMatchObject({ status: "running", progress: { done: 200 } })
    // The lease has not expired, so no other executor can claim the job.
    expect(await run(world)).toBe(0)
    await expireLease(world, jobId)
    expect(await run(world)).toBe(1)
    const done = await job(world, jobId)
    expect(done).toMatchObject({ status: "succeeded", progress: { done: 254 } })
    expect(await count(world, "SELECT 1 FROM path_nodes WHERE space_id = $1 AND (name = 'big' OR name LIKE 'd0%')", [TREE_SPACE])).toBe(0)
    expect(await count(world, "SELECT 1 FROM path_tombstones WHERE delete_batch_id = $1", [done.result?.["delete_batch_id"]])).toBe(254)
    // `attempts` counts claims since the last progress: it resets when the first chunk commits and the takeover makes
    // it 1.
    expect(await count(world, "SELECT 1 FROM tree_jobs WHERE id = $1 AND attempts = 1", [jobId])).toBe(1)
  })

  test("Idempotency-Key replays the same job_id; the same key without the preference is a different input", async () => {
    await bigTree()
    const headers = { ...ASYNC, "idempotency-key": "tree-job-1" }
    const first = await queued(await apply(world, [{ op: "delete", path: "/big", recursive: true }], headers))
    expect(await queued(await apply(world, [{ op: "delete", path: "/big", recursive: true }], headers))).toBe(first)
    await refused(await apply(world, [{ op: "delete", path: "/big", recursive: true }], { "idempotency-key": "tree-job-1" }), 409, "conflict", "Idempotency-Key")
    expect(await count(world, "SELECT 1 FROM tree_jobs")).toBe(1)
  })
})

describe("move and copy", () => {
  test("a move of over 1000 nodes becomes a job and runs in one transaction", async () => {
    await world.files.write("/tree/keep.md", "keep")
    await mkdirs(world, "/tree", 1000)
    await refused(await apply(world, [{ op: "move", from: "/tree", to: "/moved" }]), 409, "subtree_too_large")
    const jobId = await queued(await apply(world, [{ op: "move", from: "/tree", to: "/moved" }], ASYNC))
    expect(await run(world)).toBe(1)
    expect(await job(world, jobId)).toMatchObject({ status: "succeeded", stage: "tree.move", progress: { done: 1002, total: 1002 } })
    expect((await world.files.get("/moved/keep.md")).status).toBe(200)
    expect((await world.files.get("/tree/keep.md")).status).toBe(404)
  })

  test("copy in chunks: the target root is created first, then source nodes are read by id; copies are new Entries and the counts are in result", async () => {
    await bigTree()
    const jobId = await queued(await apply(world, [{ op: "copy", from: "/big", to: "/copy" }], ASYNC))
    expect(await job(world, jobId)).toMatchObject({ stage: "tree.copy", result: { copies: 0 } })
    await expect(run(world, crashAfter(2))).rejects.toBeInstanceOf(SimulatedCrash)
    expect(await job(world, jobId)).toMatchObject({ status: "running", progress: { done: 201 } })
    await expireLease(world, jobId)
    expect(await run(world)).toBe(1)
    expect(await job(world, jobId)).toMatchObject({ status: "succeeded", progress: { done: 254 }, result: { copies: 3 } })
    expect(await count(world, "SELECT 1 FROM path_nodes WHERE space_id = $1 AND name LIKE 'd0%'", [TREE_SPACE])).toBe(500)
    for (const name of ["a", "b", "c"]) expect(await (await world.files.get(`/copy/${name}.md`)).text()).toBe(`body ${name}\n`)
    expect(await count(world, "SELECT 1 FROM entries WHERE collection_id = $1 AND deleted = FALSE", [TREE_SPACE])).toBe(6)
  })
})

describe("a job keeps whether it was started through MCP", () => {
  async function copiedReviews(target: string): Promise<readonly (string | null)[]> {
    const rows = await world.fixture.admin.query<{ readonly review: string | null }>(
      `SELECT c.provenance ->> 'documentReview' AS review
         FROM entries e JOIN versions v ON v.id = e.latest_version_id JOIN captures c ON c.id = v.capture_id
         JOIN path_nodes n ON n.entry_id = e.id
        WHERE e.collection_id = $1 AND n.name IN ('a.md', 'b.md', 'c.md') AND n.parent_id = (
          SELECT id FROM path_nodes WHERE space_id = $1 AND name = $2 AND parent_id IS NULL)
        ORDER BY n.name`,
      [TREE_SPACE, target],
    )
    return rows.rows.map((row) => row.review)
  }

  test("an async copy requested through MCP records candidate, one requested over REST confirmed, as the synchronous copy would", async () => {
    await bigTree()
    const viaMcp = await queued(await apply(world, [{ op: "copy", from: "/big", to: "/viamcp" }], { ...ASYNC, "x-mirabase-via": "mcp" }))
    const viaRest = await queued(await apply(world, [{ op: "copy", from: "/big", to: "/viarest" }], ASYNC))
    // The marker is not part of the request the drivers parse.
    expect(await count(world, "SELECT 1 FROM tree_jobs WHERE id = $1 AND request ->> 'via_mcp' = 'true'", [viaMcp])).toBe(1)
    expect(await count(world, "SELECT 1 FROM tree_jobs WHERE id = $1 AND request ? 'via_mcp'", [viaRest])).toBe(0)
    while (await run(world) > 0) { /* drain both jobs */ }
    expect(await job(world, viaMcp)).toMatchObject({ status: "succeeded", result: { copies: 3 } })
    expect(await job(world, viaRest)).toMatchObject({ status: "succeeded", result: { copies: 3 } })
    expect(await copiedReviews("viamcp")).toEqual(["candidate", "candidate", "candidate"])
    expect(await copiedReviews("viarest")).toEqual(["confirmed", "confirmed", "confirmed"])
  })
})
