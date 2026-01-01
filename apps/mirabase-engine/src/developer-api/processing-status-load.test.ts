import { afterEach, expect, test } from "vitest"

import { runInTenantScope } from "@mirabase/database"

import { PrincipalIdSchema, TenantIdSchema, type AuthContext } from "../access/auth/index.js"
import { distillAvailability } from "../cloud-api/memory-processing.js"
import { MIN_RECHECK_MS, preferWaitersHeld, waitForVersionSettled, waitForVersionsSettled } from "../cloud-api/prefer-wait.js"
import { readWriteStatuses } from "../cloud-api/write-status.js"
import { recordRoundTrips, statementsOf, type RoundTripRecorder } from "../testing/round-trips.js"
import { FILE_ENV, type Json } from "./file-test-support.js"
import { openWebhookWorld, send, SPACE, type WebhookWorld } from "./webhook-test-support.js"
import { TREE_SPACE, TREE_TENANT } from "./tree-test-support.js"

// Read amplification when reading status by version. Distillation status of conversation batches must not cost one
// query per version, and waiting requests must share reads instead of each re-reading its version on every Space
// notification.

const EVENTS_ON = { ...FILE_ENV, MIRABASE_DEVELOPER_PROCESSING_EVENTS: "on" } as const

let world: WebhookWorld | undefined
let recorder: RoundTripRecorder | undefined

afterEach(async () => {
  recorder?.stop()
  recorder = undefined
  await world?.fixture.close()
  world = undefined
})

function alice(key: string): AuthContext {
  return {
    tenant_id: TenantIdSchema.parse(TREE_TENANT), principal_id: PrincipalIdSchema.parse("principal-alice"), roles: ["tenant_admin"],
    entitlements: [], capabilities: ["knowledge:read", "knowledge:write", "knowledge:manage"], api_key: { key_id: key },
  }
}

test("100 conversation batch versions: one status read takes 3 queries regardless of the version count", async () => {
  world = await openWebhookWorld({ engineEnv: EVENTS_ON })
  const w = world
  const versions: string[] = []
  for (let index = 0; index < 100; index += 1) {
    const response = await send(w, "POST", `${SPACE}/ingest`, {
      kind: "conversation", session_id: `s-${String(index)}`, messages: [{ role: "user", content: `message ${String(index)}` }],
    })
    expect(response.status, await response.clone().text()).toBe(202)
    versions.push(((await response.json()) as Json)["version_id"] as string)
  }
  recorder = recordRoundTrips()
  const statuses = await runInTenantScope(TREE_TENANT, () =>
    readWriteStatuses(w.fixture.engine.db, alice(w.admin.id), versions, distillAvailability(w.fixture.engine)))
  const statements = statementsOf(recorder.take()).filter((sql) => !/^SET\b|^SELECT set_config\(/u.test(sql))
  expect(statuses.size).toBe(100)
  expect([...statuses.values()].every((status) => status.memory !== undefined)).toBe(true)
  expect(statements).toHaveLength(3)
})

test("20 requests waiting on one version through 60 Space notifications share reads on a 250 ms tick", async () => {
  world = await openWebhookWorld({ engineEnv: EVENTS_ON })
  const w = world
  const write = await w.files.write("/load/a.md", "never processed while waiting")
  const topic = w.fixture.engine.changeFeed.topic(TREE_TENANT, TREE_SPACE)
  recorder = recordRoundTrips()
  const started = performance.now()
  const waits = Array.from({ length: 20 }, (_, index) => waitForVersionsSettled({
    engine: w.fixture.engine, auth: alice(`key_load${String(index)}`), spaceId: TREE_SPACE, versionIds: [write.version_id],
    seconds: 2, target: "processed",
  }))
  for (let round = 0; round < 60; round += 1) {
    w.fixture.engine.changeFeed.waiters.publish(topic)
    await new Promise((resolve) => { setTimeout(resolve, 25) })
  }
  await Promise.all(waits)
  const elapsed = performance.now() - started
  const reads = statementsOf(recorder.take()).filter((sql) => sql.startsWith("/* write-status */")).length
  // One check is two queries (version, jobs). Over 2 seconds at 250 ms per tick that is about 9 ticks, plus a margin.
  expect(reads).toBeLessThanOrEqual(2 * (Math.ceil(elapsed / MIN_RECHECK_MS) + 2))
})

test("a disconnected wait releases its tenant, process and per-key slots at once", async () => {
  world = await openWebhookWorld({ engineEnv: EVENTS_ON })
  const w = world
  const write = await w.files.write("/abort/a.md", "never processed")
  const controllers = Array.from({ length: 40 }, () => new AbortController())
  const started = performance.now()
  const waits = controllers.map((controller, index) => index % 2 === 0
    ? waitForVersionsSettled({ engine: w.fixture.engine, auth: alice(`key_ab${String(index)}`), spaceId: TREE_SPACE, versionIds: [write.version_id], seconds: 10, target: "processed", signal: controller.signal })
    : waitForVersionSettled({ engine: w.fixture.engine, auth: alice(`key_ab${String(index)}`), spaceId: TREE_SPACE, versionId: write.version_id, seconds: 10, target: "processed", signal: controller.signal }))
  await new Promise((resolve) => { setTimeout(resolve, 300) })
  expect(preferWaitersHeld(TREE_TENANT).tenant).toBe(40)
  for (const controller of controllers) controller.abort()
  await Promise.all(waits)
  expect(preferWaitersHeld(TREE_TENANT)).toEqual({ tenant: 0, process: 0 })
  const slots = Array.from({ length: 4 }, () => w.fixture.engine.changeFeed.waiters.enter({ owner: "key:key_ab0", topic: "t" }))
  for (const slot of slots) slot.leave()
  expect(performance.now() - started).toBeLessThan(3000)
})
