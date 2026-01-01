import { afterEach, beforeEach, describe, expect, test } from "vitest"

import { sweepFinishedTreeJobs, treeJobWorkerOptions } from "../cloud-api/tree-jobs/index.js"
import { startWorkerPool } from "../jobs/worker-pool.js"
import { createMirabaseTenantLifecyclePort, processPendingTenantDeletionCleanupForWorker } from "../tenancy/tenant-lifecycle.js"
import { TREE_SPACE, TREE_TENANT } from "./tree-test-support.js"
import {
  apply, ASYNC, count, job, mkdirs, openWorld, queued, refused, run, send, type World,
} from "./tree-jobs-test-support.js"

// Lifecycle of async subtree jobs: per-chunk reauthorization, limits, read visibility, tenant deletion, retention, and
// no hooks when the feature is off.

let world: World

beforeEach(async () => { world = await openWorld() })

afterEach(async () => { await world.fixture.close() })

const MEMBERS = `/v2/spaces/${TREE_SPACE}/members`

async function bigTree(): Promise<void> {
  for (const name of ["a", "b"]) await world.files.write(`/big/${name}.md`, `body ${name}\n`)
  await mkdirs(world, "/big", 250)
}

async function carolDeletes(): Promise<string> {
  return queued(await apply(world, [{ op: "delete", path: "/big", recursive: true }], ASYNC, world.carol.token))
}

/** Runs `change` after the first chunk commits, then runs to the end. Returns the job. */
async function changeAfterFirstChunk(jobId: string, change: () => Promise<void>) {
  await run(world, { afterChunk: async ({ chunk }) => { if (chunk === 1) await change() } })
  return job(world, jobId)
}

function bigNodes(): Promise<number> {
  return count(world, "SELECT 1 FROM path_nodes WHERE space_id = $1 AND (name = 'big' OR name LIKE 'd0%')", [TREE_SPACE])
}

// `/big` plus its 250 directories is 251 nodes. The first chunk deletes 2 files and then the 198 deepest directories,
// leaving 53.


describe("each chunk is reauthorized", () => {
  test("a key revoked midway: the next chunk gets 401, the job ends failed and the earlier chunk's deletions stay", async () => {
    await bigTree()
    const jobId = await carolDeletes()
    const done = await changeAfterFirstChunk(jobId, async () => {
      await world.fixture.admin.query("UPDATE api_keys SET revoked_at = now() WHERE id = $1", [world.carol.id])
    })
    expect(done).toMatchObject({ status: "failed", error: { code: "unauthorized" }, progress: { done: 200 } })
    expect(await bigNodes()).toBe(53)
  })

  test("membership removed midway: the next chunk gets 404, the same response as a request", async () => {
    await bigTree()
    const jobId = await carolDeletes()
    const done = await changeAfterFirstChunk(jobId, async () => {
      expect((await send(world, "DELETE", `${MEMBERS}/principal-carol`)).status).toBe(204)
    })
    expect(done.status).toBe("failed")
    expect(done.error?.code).toBe("not_found")
    expect(await bigNodes()).toBe(53)
  })

  test("write root moved elsewhere midway: the next chunk gets 403 outside_write_root", async () => {
    await bigTree()
    await world.files.write("/elsewhere/x.md", "x")
    const jobId = await carolDeletes()
    const done = await changeAfterFirstChunk(jobId, async () => {
      const response = await send(world, "PUT", `${MEMBERS}/principal-carol`, { role: "editor", write_root: "/elsewhere" })
      expect(response.status, await response.clone().text()).toBe(200)
    })
    expect(done).toMatchObject({ status: "failed", error: { code: "outside_write_root", field: "operations[0].path" } })
    expect(await bigNodes()).toBe(53)
  })
})

describe("limits", () => {
  async function seedQueued(n: number): Promise<void> {
    for (let index = 0; index < n; index += 1) {
      await world.fixture.admin.query(
        `INSERT INTO tree_jobs (tenant, id, space_id, kind, principal_id, request)
         VALUES ($1, $2, $3, 'delete', 'principal-alice', '{"op":"delete","path":"/x"}'::jsonb)`,
        [TREE_TENANT, `tjb_seed${String(index).padStart(12, "0")}`, TREE_SPACE],
      )
    }
  }

  test("export jobs and tree-changing jobs are counted separately: a read-only member filling the export limit does not block the owner's tree changes, and vice versa", async () => {
    await bigTree()
    for (let index = 0; index < 4; index += 1) {
      await world.fixture.admin.query(
        `INSERT INTO tree_jobs (tenant, id, space_id, kind, principal_id, request)
         VALUES ($1, $2, $3, 'export', 'principal-carol', '{"op":"export"}'::jsonb)`,
        [TREE_TENANT, `tjb_exp${String(index).padStart(13, "0")}`, TREE_SPACE],
      )
    }
    await refused(await send(world, "POST", `/v2/spaces/${TREE_SPACE}/exports`, {}), 429, "too_many_jobs")
    await queued(await apply(world, [{ op: "delete", path: "/big", recursive: true }], ASYNC))
  })

  test("a Space has at most 4 unfinished jobs: the 5th returns 429 too_many_jobs with Retry-After; finished jobs do not count", async () => {
    await bigTree()
    await seedQueued(4)
    const refusedResponse = await apply(world, [{ op: "delete", path: "/big", recursive: true }], ASYNC)
    await refused(refusedResponse.clone(), 429, "too_many_jobs")
    expect(refusedResponse.headers.get("retry-after")).toBe("30")
    // No job was created and no quota was charged.
    expect(await count(world, "SELECT 1 FROM tree_jobs")).toBe(4)
    await world.fixture.admin.query(
      "UPDATE tree_jobs SET status = 'failed', request = NULL, finished_at = now(), error_code = 'internal_error' WHERE id = 'tjb_seed000000000000'",
    )
    await queued(await apply(world, [{ op: "delete", path: "/big", recursive: true }], ASYNC))
  })

  test("a branch with an unfinished merge job: another merge, synchronous included, returns 409 merge_in_progress", async () => {
    const branch = await world.branches.create("busy")
    await world.branches.write(branch.id, "/a.md", "a")
    await world.fixture.admin.query(
      `INSERT INTO tree_jobs (tenant, id, space_id, kind, principal_id, branch_id, request)
       VALUES ($1, 'tjb_mergebusy00000000', $2, 'merge', 'principal-alice', $3, '{}'::jsonb)`,
      [TREE_TENANT, TREE_SPACE, branch.id],
    )
    await refused(await world.branches.merge(branch.id, { message: "m" }), 409, "merge_in_progress", "branch_id")
    // The database blocks it too, with a partial unique index.
    await expect(world.fixture.admin.query(
      `INSERT INTO tree_jobs (tenant, id, space_id, kind, principal_id, branch_id, request)
       VALUES ($1, 'tjb_mergebusy00000001', $2, 'merge', 'principal-alice', $3, '{}'::jsonb)`,
      [TREE_TENANT, TREE_SPACE, branch.id],
    )).rejects.toMatchObject({ code: "23505" })
  })
})

describe("reads", () => {
  test("the requester and the Space owner can see a job and others get the same 404 as a missing one; an unreadable tjb_ id does not fall through to the Entry job table", async () => {
    await bigTree()
    const jobId = await carolDeletes()
    expect((await job(world, jobId, world.carol.token)).stage).toBe("tree.delete")
    expect((await job(world, jobId)).stage).toBe("tree.delete")
    const reader = await world.fixture.seedKey({ principalId: "principal-editor" })
    await world.fixture.admin.query(
      "INSERT INTO space_acl (tenant, space_id, principal_id, role) VALUES ($1, $2, 'principal-editor', 'editor')",
      [TREE_TENANT, TREE_SPACE],
    )
    await refused(await send(world, "GET", `/v2/jobs/${jobId}`, undefined, reader.token), 404, "not_found", "job_id")
    await refused(await send(world, "GET", "/v2/jobs/tjb_0000000000000000"), 404, "not_found", "job_id")
    // With a key narrowed to another Space, the requester cannot see it either.
    const narrowed = await world.fixture.seedKey({ principalId: "principal-carol", allowedSpaceIds: ["col-default-carol"] })
    await refused(await send(world, "GET", `/v2/jobs/${jobId}`, undefined, narrowed.token), 404, "not_found")
  })
})

describe("tenant deletion and retention", () => {
  test("tenant deletion clears the job table", async () => {
    await bigTree()
    await queued(await apply(world, [{ op: "delete", path: "/big", recursive: true }], ASYNC))
    await createMirabaseTenantLifecyclePort(world.fixture.engine).deleteTenant({ tenantId: TREE_TENANT })
    await processPendingTenantDeletionCleanupForWorker(world.fixture.engine)
    expect(await count(world, "SELECT 1 FROM tree_jobs")).toBe(0)
  })

  test("finished rows are deleted after 7 days; unexpired and unfinished rows stay", async () => {
    await bigTree()
    const done = await queued(await apply(world, [{ op: "delete", path: "/big", recursive: true }], ASYNC))
    expect(await run(world)).toBe(1)
    expect((await job(world, done)).status).toBe("succeeded")
    await world.files.write("/second/a.md", "a")
    await mkdirs(world, "/second", 250)
    const pending = await queued(await apply(world, [{ op: "delete", path: "/second", recursive: true }], ASYNC))
    expect(await sweepFinishedTreeJobs(world.fixture.engine.db)).toBe(0)
    await world.fixture.admin.query("UPDATE tree_jobs SET finished_at = now() - interval '8 days' WHERE id = $1", [done])
    expect(await sweepFinishedTreeJobs(world.fixture.engine.db)).toBe(1)
    expect(await count(world, "SELECT 1 FROM tree_jobs WHERE id = $1", [pending])).toBe(1)
    await refused(await send(world, "GET", `/v2/jobs/${done}`), 404, "not_found")
  })
})

describe("wiring", () => {
  test("the worker pool gets the hook only when the feature is on, with a 2-second interval; when off it gets an empty object", async () => {
    const options = treeJobWorkerOptions(world.fixture.engine)
    expect(options.treeJobsIntervalMs).toBe(2_000)
    expect(options.runTreeJobs).toBeTypeOf("function")
    expect(options.subscribeTreeJobs).toBeTypeOf("function")
    const off = { ...world.fixture.engine, changeFeed: { ...world.fixture.engine.changeFeed, enabled: false } }
    expect(treeJobWorkerOptions(off)).toEqual({})
  })

  test("a half-configured pool fails at once", () => {
    expect(() => startWorkerPool(world.fixture.engine, { count: 0, treeJobsIntervalMs: 2_000 })).toThrow(/require runTreeJobs/u)
    expect(() => startWorkerPool(world.fixture.engine, { count: 0, runTreeJobs: () => Promise.resolve() })).toThrow(/treeJobsIntervalMs/u)
  })

  test("enqueueing wakes the executor in the same process without waiting for the interval", async () => {
    await bigTree()
    let wakeups = 0
    let resolve: () => void = () => undefined
    const ran = new Promise<void>((done) => { resolve = done })
    const options = treeJobWorkerOptions(world.fixture.engine)
    const pool = startWorkerPool(world.fixture.engine, {
      count: 0,
      treeJobsIntervalMs: 3_600_000,
      ...(options.subscribeTreeJobs === undefined ? {} : { subscribeTreeJobs: options.subscribeTreeJobs }),
      runTreeJobs: async (signal) => {
        wakeups += 1
        await options.runTreeJobs?.(signal)
        if (wakeups >= 2) resolve()
      },
    })
    try {
      const jobId = await queued(await apply(world, [{ op: "delete", path: "/big", recursive: true }], ASYNC))
      await ran
      expect((await job(world, jobId)).status).toBe("succeeded")
    } finally {
      await pool.stop()
    }
  })
})
