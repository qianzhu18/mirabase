import { afterEach, beforeEach, expect, test } from "vitest"

import type { Db } from "@mirabase/database"
import { claimTreeJob, TreeJobLeaseLost } from "../tree-jobs/store.js"
import { TREE_DRIVERS } from "../cloud-api/tree-jobs/tree-chunks.js"
import { resolveDeveloperLimits } from "../developer-api/config.js"
import { openSharedSchema, type SharedSchema } from "../testing/concurrency.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV, fileClient } from "./file-test-support.js"
import { TREE_SPACE, TREE_TENANT } from "./tree-test-support.js"

// Two executors compete for one job. The claim uses `FOR UPDATE SKIP LOCKED`: a third connection holding the lock pins
// one side and the other skips without waiting. After a lease expires and another executor takes over, the original
// cannot commit its next chunk (fencing). No sleeping.

const OPERATIONS = `/v2/spaces/${TREE_SPACE}/tree/operations`

let schema: SharedSchema
let first: ApiKeyFixture
let second: ApiKeyFixture
let admin: SeededApiKey
let holder: Db
let jobId: string

beforeEach(async () => {
  schema = await openSharedSchema()
  first = await createApiKeyFixture({ engineEnv: FILE_ENV, dataDir: schema.dataDir })
  second = await createApiKeyFixture({ engineEnv: FILE_ENV, dataDir: schema.dataDir, provision: false })
  admin = await first.seedKey({ principalId: "principal-alice" })
  const app = first.appWithEnv(FILE_ENV)
  await fileClient(app, () => admin.token).write("/big/a.md", "a")
  const operations = Array.from({ length: 200 }, (_, index) => ({ op: "mkdir", path: `/big/d${String(index).padStart(4, "0")}` }))
  expect((await app.request(OPERATIONS, { method: "POST", headers: keyHeaders(admin.token), body: JSON.stringify({ operations }) })).status).toBe(200)
  const queued = await app.request(OPERATIONS, {
    method: "POST", headers: keyHeaders(admin.token, { prefer: "respond-async" }),
    body: JSON.stringify({ operations: [{ op: "delete", path: "/big", recursive: true }] }),
  })
  expect(queued.status, await queued.clone().text()).toBe(202)
  jobId = (await queued.json() as { job_id: string }).job_id
  holder = await schema.openUnscoped()
})

afterEach(async () => {
  await Promise.allSettled([first.close(), second.close()])
  await schema.dispose()
})

test("another executor holds the job row: the claim skips it without waiting and succeeds only after release", async () => {
  await holder.exec("BEGIN; SET LOCAL mirabase.tenant = '*'")
  await holder.query("SELECT id FROM tree_jobs WHERE tenant = $1 AND id = $2 FOR UPDATE", [TREE_TENANT, jobId])
  // A locked row is not waited for: otherwise this statement would hang until the lock-holding connection commits.
  expect(await claimTreeJob(second.engine.db)).toBeUndefined()
  await holder.exec("COMMIT")
  expect((await claimTreeJob(second.engine.db))?.id).toBe(jobId)
})

test("two executors claiming the same job at once: only one gets it", async () => {
  const claims = await Promise.all([claimTreeJob(first.engine.db), claimTreeJob(second.engine.db)])
  expect(claims.filter((claim) => claim !== undefined).map((claim) => claim?.id)).toEqual([jobId])
})

test("an expired lease taken over: the original executor cannot commit its next chunk and writes nothing; the new one continues", async () => {
  const limits = resolveDeveloperLimits(first.engine.env)
  const stale = await claimTreeJob(first.engine.db)
  if (stale === undefined) throw new Error("job was not claimed")
  await first.admin.query("UPDATE tree_jobs SET next_run_at = now() - interval '1 second', lease_expires_at = now() - interval '1 second' WHERE id = $1", [jobId])
  const fresh = await claimTreeJob(second.engine.db)
  if (fresh === undefined) throw new Error("expired lease was not reclaimed")
  expect(fresh.lease_token).not.toBe(stale.lease_token)
  const nodesBefore = (await first.admin.query<{ count: number }>("SELECT count(*)::int AS count FROM path_nodes WHERE space_id = $1", [TREE_SPACE])).rows[0]?.count
  await expect(TREE_DRIVERS.delete(first.engine, stale, limits)).rejects.toBeInstanceOf(TreeJobLeaseLost)
  expect((await first.admin.query<{ count: number }>("SELECT count(*)::int AS count FROM path_nodes WHERE space_id = $1", [TREE_SPACE])).rows[0]?.count).toBe(nodesBefore)
  expect(await TREE_DRIVERS.delete(second.engine, fresh, limits)).toBe("continue")
  expect(await TREE_DRIVERS.delete(second.engine, fresh, limits)).toBe("done")
  expect((await first.admin.query<{ status: string; attempts: number }>("SELECT status, attempts FROM tree_jobs WHERE id = $1", [jobId])).rows[0])
    // Claimed twice; the count resets when the second claim makes progress.
    .toEqual({ status: "succeeded", attempts: 0 })
})
