import { afterEach, beforeEach, describe, expect, test } from "vitest"

import { TREE_SPACE, TREE_TENANT } from "./tree-test-support.js"
import type { Json } from "./file-test-support.js"
import { ASYNC, count, crashAfter, expireLease, job, openWorld, queued, refused, run, SimulatedCrash, type World } from "./tree-jobs-test-support.js"

// Branch merge with `Prefer: respond-async`: over 1000 entries it becomes a job. The first phase plans read-only and
// fails on a conflict without writing. After that each chunk has 200 entries; if main changes midway the job ends
// `failed` and the paths already merged have been removed from the branch.

let world: World

beforeEach(async () => { world = await openWorld() })

afterEach(async () => { await world.fixture.close() })

async function branchDirs(branchId: string, count: number): Promise<void> {
  for (let start = 0; start < count; start += 200) {
    const operations: Json[] = []
    for (let index = start; index < Math.min(count, start + 200); index += 1) {
      operations.push({ op: "mkdir", path: `/many/d${String(index).padStart(4, "0")}` })
    }
    const response = await world.branches.ops(branchId, operations)
    expect(response.status, await response.clone().text()).toBe(200)
  }
}

function mainDirs(): Promise<number> {
  return count(world, "SELECT 1 FROM path_nodes WHERE space_id = $1 AND name LIKE 'd0%'", [TREE_SPACE])
}

describe("async merge", () => {
  test("without the preference it still returns 409 merge_too_large; with it 202, and when done the branch is merged and the result is the entry count", async () => {
    await world.files.write("/x.md", "main\n")
    const branch = await world.branches.create("big")
    await world.branches.write(branch.id, "/x.md", "branch\n")
    await branchDirs(branch.id, 1000)
    await refused(await world.branches.merge(branch.id, { message: "all" }), 409, "merge_too_large")
    const jobId = await queued(await world.branches.merge(branch.id, { message: "all" }, ASYNC))
    expect(await job(world, jobId)).toMatchObject({ status: "queued", stage: "branch.merge", progress: { done: 0, total: 1002 } })
    // A branch has at most one merge at a time, synchronous ones included.
    await refused(await world.branches.merge(branch.id, { message: "again" }), 409, "merge_in_progress", "branch_id")

    await expect(run(world, crashAfter(3))).rejects.toBeInstanceOf(SimulatedCrash)
    expect(await job(world, jobId)).toMatchObject({ status: "running", progress: { done: 400 } })
    await expireLease(world, jobId)
    expect(await run(world)).toBe(1)
    expect(await job(world, jobId)).toMatchObject({
      status: "succeeded", progress: { done: 1002, total: 1002 }, result: { merged: 1002, proposed: 0, skipped: 0 },
    })
    expect(await mainDirs()).toBe(1000)
    expect(await (await world.files.get("/x.md")).text()).toBe("branch\n")
    expect((await world.fixture.admin.query<{ state: string }>("SELECT state FROM branches WHERE id = $1", [branch.id])).rows[0]?.state).toBe("merged")
    expect(await count(world, "SELECT 1 FROM branch_nodes WHERE branch_id = $1", [branch.id])).toBe(0)
    expect(await count(world, "SELECT 1 FROM access_events WHERE action = 'branch.merge' AND resource_id = $1", [branch.id])).toBe(1)
  })

  test("a conflict in the first phase: the job fails with merge_conflict, result.conflicts lists the conflicts and nothing is written to main", async () => {
    await world.files.write("/x.md", "v1\n")
    const branch = await world.branches.create("conflict")
    await world.branches.write(branch.id, "/x.md", "branch\n")
    await world.files.write("/x.md", "v2 on main\n")
    await branchDirs(branch.id, 1000)
    const jobId = await queued(await world.branches.merge(branch.id, { message: "all" }, ASYNC))
    expect(await run(world)).toBe(1)
    const failed = await job(world, jobId)
    expect(failed).toMatchObject({ status: "failed", error: { code: "merge_conflict" }, progress: { done: 0 } })
    expect(failed.result?.["conflicts"]).toEqual([expect.objectContaining({ path: "/x.md" })])
    expect(await mainDirs()).toBe(0)
    expect(await (await world.files.get("/x.md")).text()).toBe("v2 on main\n")
    expect((await world.fixture.admin.query<{ state: string }>("SELECT state FROM branches WHERE id = $1", [branch.id])).rows[0]?.state).toBe("active")
  })

  test("main changed midway: a later chunk conflicts, the job ends failed, merged paths have left the branch, and a second request continues", async () => {
    await world.files.write("/x.md", "v1\n")
    const branch = await world.branches.create("midway")
    await world.branches.write(branch.id, "/x.md", "branch\n")
    await branchDirs(branch.id, 1000)
    const jobId = await queued(await world.branches.merge(branch.id, { message: "all" }, ASYNC))
    // Directories come first, so the file is in the last chunk. Main is changed after the second chunk commits.
    await run(world, {
      afterChunk: async ({ chunk }) => {
        if (chunk === 2) await world.files.write("/x.md", "changed on main\n")
      },
    })
    expect(await job(world, jobId)).toMatchObject({ status: "failed", error: { code: "merge_conflict" }, progress: { done: 1000 } })
    // 1002 entries: `/many`, 1000 directories and `/x.md`. The last chunk holds the last directory and `/x.md` and is
    // not written at all; the five earlier chunks are on main and removed from the branch.
    expect(await mainDirs()).toBe(999)
    expect(await count(world, "SELECT 1 FROM branch_nodes WHERE branch_id = $1", [branch.id])).toBe(2)
    expect(await (await world.files.get("/x.md")).text()).toBe("changed on main\n")
    const again = await world.branches.merge(branch.id, { message: "rest", on_conflict: "keep_branch" })
    expect(again.status, await again.clone().text()).toBe(200)
    expect(await mainDirs()).toBe(1000)
    expect(await (await world.files.get("/x.md")).text()).toBe("branch\n")
  })

  test("a branch abandoned before the run: the job fails with branch_not_active and writes nothing to main", async () => {
    const branch = await world.branches.create("abandon")
    await branchDirs(branch.id, 1001)
    const jobId = await queued(await world.branches.merge(branch.id, { message: "all" }, ASYNC))
    await world.fixture.admin.query("UPDATE branches SET state = 'abandoned', closed_at = now() WHERE tenant = $1 AND id = $2", [TREE_TENANT, branch.id])
    expect(await run(world)).toBe(1)
    expect(await job(world, jobId)).toMatchObject({ status: "failed", error: { code: "branch_not_active" } })
    expect(await mainDirs()).toBe(0)
  })
})
