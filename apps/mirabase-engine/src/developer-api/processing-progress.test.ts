import { bindDbToScope } from "@mirabase/database"
import { afterEach, beforeEach, describe, expect, test } from "vitest"

import { processOneJob, processUntilIdle } from "../ingest.js"
import { bootstrapDeveloperTenant } from "../ops/developer-bootstrap.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture } from "./api-key-test-support.js"
import { FILE_ENV } from "./file-test-support.js"

/**
 * Processing progress: the stage an Entry has reached and what it waits for; a Space's counts, throughput and queue;
 * `pending_processing` when retrieval results may be incomplete. The worker is advanced one step at a time with a read
 * after each.
 */

const TENANT = "tenant-progress"

type Json = Record<string, unknown>

let fixture: ApiKeyFixture
let app: ApiKeyFixture["app"]
let token: string
let other: string
let principal: string
let home: string

function send(path: string, init: RequestInit = {}): Promise<Response> {
  return Promise.resolve(app.request(path, { ...init, headers: keyHeaders(token, init.headers as Record<string, string> | undefined) }))
}

async function json(path: string, init: RequestInit = {}): Promise<Json> {
  const response = await send(path, init)
  expect(response.status).toBeLessThan(300)
  return await response.json() as Json
}

async function write(space: string, path: string, text: string): Promise<string> {
  const body = await json(`/v2/spaces/${space}/files?path=${encodeURIComponent(path)}`, {
    method: "PUT", headers: { "content-type": "text/markdown" }, body: text,
  })
  return (body["entry"] as Json)["id"] as string
}

const entryProcessing = (id: string): Promise<Json> => json(`/v2/entries/${id}/processing`)

beforeEach(async () => {
  fixture = await createApiKeyFixture({ engineEnv: FILE_ENV })
  app = fixture.appWithEnv(FILE_ENV)
  const receipt = await bootstrapDeveloperTenant(
    bindDbToScope(fixture.engine.db, { kind: "tenant", tenant: TENANT }),
    { tenantId: TENANT, spaceName: "Default", keyName: "root" },
  )
  token = receipt.key.token
  principal = receipt.principal_id
  home = receipt.space_id
  other = (await json("/v2/spaces", { method: "POST", body: JSON.stringify({ name: "Other" }) }))["id"] as string
})

afterEach(async () => {
  await fixture.close()
})

describe("processing progress", () => {
  test("an operator pause reports waiting_for paused on the queued stage and capacity after resume", async () => {
    const first = await write("default", "/paused/a.md", "# A\n\nalpha paused.\n")
    const admin = bindDbToScope(fixture.engine.db, { kind: "all", reason: "processing-progress-paused" })
    await admin.query("INSERT INTO job_queue_pauses (tenant, paused_by) VALUES ($1, 'operator')", [TENANT])
    expect(await entryProcessing(first)).toMatchObject({ stage: "queued", queue: { waiting_for: "paused" } })
    await admin.query("DELETE FROM job_queue_pauses WHERE tenant = $1", [TENANT])
    expect(await entryProcessing(first)).toMatchObject({ stage: "queued", queue: { waiting_for: "capacity" } })
  })

  test("queued, parsing, indexing, done: the Entry stage, progress and queue match the Space counts throughout", async () => {
    const first = await write("default", "/bulk/a.md", "# A\n\nalpha needle one.\n")
    await write("default", "/bulk/b.md", "# B\n\nbeta needle two.\n")
    const third = await write("default", "/bulk/c.md", "# C\n\ngamma needle three.\n")
    await write(other, "/small/d.md", "# D\n\ndelta needle four.\n")

    const queued = await entryProcessing(first)
    expect(queued).toMatchObject({ stage: "queued", progress: { done: 0, total: 3 }, queue: { waiting_for: "capacity" } })
    const behind = await entryProcessing(third)
    expect((behind["queue"] as Json)["position"]).toBeGreaterThan((queued["queue"] as Json)["position"] as number)

    const space = await json("/v2/spaces/default/processing")
    expect(space).toMatchObject({
      counts: { queued: 3, processing: 0, searchable: 0, ready: 0, failed: 0 },
      stages: { queued: 3, extracting: 0, indexing: 0, enriching: 0 },
      waiting_for_capacity: true,
      queue_position: 0,
    })
    expect(space["oldest_queued_seconds"]).toEqual(expect.any(Number))
    expect(space).not.toHaveProperty("eta_seconds")

    // Retrieval results may lack entries still being processed. This is reported separately from `partial`, which means
    // retrieval itself degraded.
    const searched = await json("/v2/retrieval/search", { method: "POST", body: JSON.stringify({ query: "needle" }) })
    expect(searched).toMatchObject({ pending_processing: { entries: 4 } })

    // When the first entry's parse finishes, its next stage inherits its position and does not queue behind the Space's
    // remaining parses.
    expect(await processOneJob(fixture.engine)).toBe(true)
    expect(await entryProcessing(first)).toMatchObject({ stage: "indexing", progress: { done: 1, total: 3 } })
    // The first parse of another Space is ahead in the same round (same rank, enqueued earlier): the two Spaces
    // alternate, one step each.
    expect(await processOneJob(fixture.engine)).toBe(true)
    expect(await entryProcessing(first)).toMatchObject({ stage: "indexing", progress: { done: 1, total: 3 } })
    expect(await processOneJob(fixture.engine)).toBe(true)
    expect(await entryProcessing(first)).toMatchObject({ stage: "indexing", progress: { done: 2, total: 3 } })

    await processUntilIdle(fixture.engine)
    expect(await entryProcessing(first)).toMatchObject({ stage: "ready", progress: { done: 3, total: 3 } })
    const done = await json("/v2/spaces/default/processing")
    expect(done).toMatchObject({ counts: { queued: 0, processing: 0, ready: 3 }, waiting_for_capacity: false })
    expect(done).not.toHaveProperty("queue_position")
    expect(done["searchable_per_minute"]).toEqual(expect.any(Number))
    const settled = await json("/v2/retrieval/search", { method: "POST", body: JSON.stringify({ query: "needle" }) })
    expect(settled).not.toHaveProperty("pending_processing")
  })

  test("Space counts include only Entries visible to the caller; an invisible Space is 404", async () => {
    await write(other, "/small/e.md", "# E\n\nepsilon.\n")
    const counts = (await json(`/v2/spaces/${other}/processing`))["counts"] as Json
    expect(counts["queued"]).toBe(1)
    expect((await send("/v2/spaces/col_missing/processing")).status).toBe(404)
    expect((await send("/v2/spaces/default/processing?x=1")).status).toBe(422)
    // A key narrowed to another Space gets 404 for a Space outside its scope, without revealing that it exists.
    const narrowed = await json("/v2/api-keys", {
      method: "POST",
      body: JSON.stringify({ actor_id: principal, name: "narrow", grant_capabilities: ["knowledge:read"], allowed_space_ids: [other] }),
    })
    const outside = await Promise.resolve(app.request(`/v2/spaces/${home}/processing`, { headers: keyHeaders(narrowed["token"] as string) }))
    expect(outside.status).toBe(404)
    const inside = await Promise.resolve(app.request(`/v2/spaces/${other}/processing`, { headers: keyHeaders(narrowed["token"] as string) }))
    expect(inside.status).toBe(200)
  })
})
