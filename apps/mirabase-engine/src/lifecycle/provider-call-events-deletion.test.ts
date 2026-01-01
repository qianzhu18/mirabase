import { afterEach, beforeEach, expect, test } from "vitest"

import { bindDbToScope, runInTenantScope } from "@mirabase/database"
import { createCloudTestFixture, type CloudTestFixture } from "../cloud-api/test-fixture.js"
import type { ProviderCall } from "../observability/provider-calls.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createMirabaseTenantLifecyclePort } from "../tenancy/tenant-lifecycle.js"

import { createProviderCallEventRecorder } from "./provider-call-events.js"

let fixture: CloudTestFixture

beforeEach(async () => {
  fixture = await createCloudTestFixture({
    searchIndex: new FakeSearchIndex(),
    entryCentroidIndex: new FakeEntryCentroidIndex(),
  })
})

afterEach(async () => {
  await fixture.close()
})

const CALL: ProviderCall = {
  stage: "embed_index",
  provider: "dashscope",
  model: "text-embedding-v4",
  inputTokens: 10,
  totalTokens: 10,
  estimated: false,
  outcome: "ok",
}

async function countFor(tenant: string): Promise<number> {
  const admin = bindDbToScope(fixture.engine.db, { kind: "all", reason: "test-assert" })
  const result = await admin.query<{ readonly count: number }>(
    "SELECT count(*)::int AS count FROM provider_call_events WHERE tenant = $1",
    [tenant],
  )
  return result.rows[0]?.count ?? 0
}

test("deleting a tenant leaves none of its ledger rows, keeps other rows and blocks late writes", async () => {
  const recorder = createProviderCallEventRecorder(fixture.engine.db, { flushIntervalMs: 60_000 })
  runInTenantScope("tenant-doomed", () => {
    recorder.record(CALL)
    recorder.record({ ...CALL, stage: "answer", model: "qwen-flash" })
  })
  runInTenantScope("tenant-keep", () => recorder.record(CALL))
  recorder.record({ ...CALL, stage: "other" })
  await recorder.flush()
  expect(await countFor("tenant-doomed")).toBe(2)

  await createMirabaseTenantLifecyclePort(fixture.engine).deleteTenant({ tenantId: "tenant-doomed" })

  expect(await countFor("tenant-doomed")).toBe(0)
  expect(await countFor("tenant-keep")).toBe(1)
  const admin = bindDbToScope(fixture.engine.db, { kind: "all", reason: "test-assert" })
  const untenanted = await admin.query<{ readonly count: number }>(
    "SELECT count(*)::int AS count FROM provider_call_events WHERE tenant IS NULL",
  )
  expect(untenanted.rows[0]?.count).toBe(1)

  // A call in flight at deletion time is flushed later: the lifecycle write fence rejects it and the tenant still has
  // zero rows.
  runInTenantScope("tenant-doomed", () => recorder.record(CALL))
  runInTenantScope("tenant-keep", () => recorder.record(CALL))
  await recorder.close()
  expect(await countFor("tenant-doomed")).toBe(0)
  expect(await countFor("tenant-keep")).toBe(2)
  expect(recorder.dropped).toBe(1)
})
