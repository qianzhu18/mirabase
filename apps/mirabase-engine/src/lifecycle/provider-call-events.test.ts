import { afterEach, expect, test } from "vitest"

import type { Db } from "@mirabase/database"
import { runInTenantScope } from "@mirabase/database"
import { STREAM_HARD_CAP_MS } from "../adapters/llm.js"
import { openDb } from "../db/db.js"
import { newSpanId, newTraceId, runWithContext } from "../observability/context.js"
import type { ProviderCall } from "../observability/provider-calls.js"

import {
  createProviderCallEventRecorder,
  DEFAULT_ADMISSION_TTL_SECONDS,
  listProviderCallEvents,
  PROVIDER_CALL_RETENTION_DAYS,
  sweepExpiredProviderCallEvents,
} from "./provider-call-events.js"

let db: Db | undefined

afterEach(async () => {
  await db?.close()
  db = undefined
})

const CALL: ProviderCall = {
  stage: "answer",
  provider: "dashscope",
  model: "qwen-flash",
  inputTokens: 120,
  outputTokens: 30,
  totalTokens: 150,
  estimated: false,
  outcome: "ok",
}

type StoredRow = {
  readonly tenant: string | null
  readonly stage: string
  readonly provider: string
  readonly model: string
  readonly input_tokens: number | null
  readonly output_tokens: number | null
  readonly total_tokens: number | null
  readonly units: string | null
  readonly unit: string | null
  readonly estimated: boolean
  readonly outcome: string
  readonly client: string | null
  readonly request_id: string | null
  readonly job_id: string | null
}

async function stored(target: Db): Promise<readonly StoredRow[]> {
  const result = await target.query<StoredRow>(
    `SELECT tenant, stage, provider, model, input_tokens, output_tokens, total_tokens, units::text AS units,
            unit, estimated, outcome, client, request_id, job_id
       FROM provider_call_events ORDER BY tenant NULLS FIRST, stage, model`,
  )
  return result.rows
}

test("records a call with its usage and the tenant, client and request id of the current context", async () => {
  db = await openDb()
  const recorder = createProviderCallEventRecorder(db, { flushIntervalMs: 60_000 })
  runWithContext(
    { trace_id: newTraceId(), span_id: newSpanId(), request_id: "req_abc", tenant: "tenant-a", client: "mac/1.4.0" },
    () => runInTenantScope("tenant-a", () => recorder.record(CALL)),
  )
  // Inside a job the client is background and both the job id and the originating request id are recorded.
  runWithContext(
    { trace_id: newTraceId(), span_id: newSpanId(), request_id: "req_origin", tenant: "tenant-b", job_id: "job_1", stage: "parse" },
    () => runInTenantScope("tenant-b", () =>
      recorder.record({ stage: "asr", provider: "dashscope", model: "qwen-audio-3.0-asr-flash", units: 12.5, unit: "seconds", estimated: false, outcome: "ok" })),
  )
  // Outside any request or job (startup probe) there is no tenant and the client is background.
  recorder.record({ ...CALL, stage: "other", model: "text-embedding-v4", outcome: "error", inputTokens: undefined, outputTokens: undefined, totalTokens: undefined })
  expect(recorder.pending).toBe(3)

  await recorder.flush()

  expect(recorder.pending).toBe(0)
  expect(await stored(db)).toEqual([
    {
      tenant: null, stage: "other", provider: "dashscope", model: "text-embedding-v4",
      input_tokens: null, output_tokens: null, total_tokens: null, units: null, unit: null,
      estimated: false, outcome: "error", client: "background", request_id: null, job_id: null,
    },
    {
      tenant: "tenant-a", stage: "answer", provider: "dashscope", model: "qwen-flash",
      input_tokens: 120, output_tokens: 30, total_tokens: 150, units: null, unit: null,
      estimated: false, outcome: "ok", client: "mac/1.4.0", request_id: "req_abc", job_id: null,
    },
    {
      tenant: "tenant-b", stage: "asr", provider: "dashscope", model: "qwen-audio-3.0-asr-flash",
      input_tokens: null, output_tokens: null, total_tokens: null, units: "12.5", unit: "seconds",
      estimated: false, outcome: "ok", client: "background", request_id: "req_origin", job_id: "job_1",
    },
  ])
  await recorder.close()
})

test("malformed observation data is normalized: an unknown purpose becomes other and a suspicious model string becomes redacted", async () => {
  db = await openDb()
  const recorder = createProviderCallEventRecorder(db, { flushIntervalMs: 60_000 })
  recorder.record({
    ...CALL,
    stage: "not-a-stage" as ProviderCall["stage"],
    model: "sk-live secret\nwith spaces",
    inputTokens: -5,
    units: 3,
  })
  await recorder.close()
  const [row] = await stored(db)
  expect(row).toMatchObject({ stage: "other", model: "redacted", input_tokens: null, units: null, unit: null })
})

test("with a broken database record returns synchronously, flush does not throw and the dropped count grows", async () => {
  const broken: Db = {
    query: () => Promise.reject(new Error("connection refused")),
    exec: () => Promise.reject(new Error("connection refused")),
    transaction: () => Promise.reject(new Error("connection refused")),
    close: () => Promise.resolve(),
  }
  const recorder = createProviderCallEventRecorder(broken, { flushIntervalMs: 60_000, maxBatch: 2 })
  expect(() => {
    for (let index = 0; index < 5; index += 1) recorder.record(CALL)
  }).not.toThrow()
  await expect(recorder.flush()).resolves.toBeUndefined()
  expect(recorder.pending).toBe(0)
  expect(recorder.dropped).toBe(5)
  await recorder.close()
})

test("the backlog is capped at maxPending while the database is stuck and later calls are dropped", async () => {
  let release: (() => void) | undefined
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const stuck: Db = {
    query: async () => {
      await gate
      return { rows: [] }
    },
    exec: () => Promise.resolve([]),
    transaction: () => Promise.reject(new Error("unused")),
    close: () => Promise.resolve(),
  }
  const recorder = createProviderCallEventRecorder(stuck, { flushIntervalMs: 60_000, maxBatch: 2, maxPending: 3 })
  for (let index = 0; index < 10; index += 1) recorder.record(CALL)
  // The first batch of 2 is already with the stuck database; the queue holds at most 3 and the rest are dropped.
  expect(recorder.pending).toBeLessThanOrEqual(3)
  expect(recorder.dropped).toBeGreaterThanOrEqual(5)
  release?.()
  await recorder.close()
})

test("a flush during a write joins the in-flight one and loses no row", async () => {
  let release: (() => void) | undefined
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  let inserted = 0
  const slow: Db = {
    query: async (_sql: string, params?: readonly unknown[]) => {
      await gate
      inserted += (params?.[0] as readonly unknown[] | undefined)?.length ?? 0
      return { rows: [] }
    },
    exec: () => Promise.resolve([]),
    transaction: () => Promise.reject(new Error("unused")),
    close: () => Promise.resolve(),
  }
  const recorder = createProviderCallEventRecorder(slow, { flushIntervalMs: 60_000, maxBatch: 2, maxPending: 1_000 })
  // Every full batch triggers a flush; with a stuck database these must not chain without bound.
  for (let index = 0; index < 200; index += 1) recorder.record(CALL)
  const first = recorder.flush()
  const second = recorder.flush()
  expect(second).toBe(first)

  release?.()
  await recorder.close()
  expect(inserted).toBe(200)
  expect(recorder.pending).toBe(0)
  expect(recorder.dropped).toBe(0)
})

test("after close the last batch is written and later record calls do nothing", async () => {
  db = await openDb()
  const recorder = createProviderCallEventRecorder(db, { flushIntervalMs: 60_000 })
  recorder.record(CALL)
  await recorder.close()
  recorder.record(CALL)
  await recorder.flush()
  expect(await stored(db)).toHaveLength(1)
})

test("a row for a deleted tenant is rejected by the lifecycle write fence while other tenants in the batch are written", async () => {
  db = await openDb()
  await db.query("INSERT INTO tenant_lifecycle_state (tenant, state) VALUES ('tenant-gone', 'deleted')")
  const recorder = createProviderCallEventRecorder(db, { flushIntervalMs: 60_000 })
  runInTenantScope("tenant-gone", () => recorder.record(CALL))
  runInTenantScope("tenant-live", () => recorder.record(CALL))
  await recorder.close()
  expect((await stored(db)).map((row) => row.tenant)).toEqual(["tenant-live"])
  expect(recorder.dropped).toBe(1)
})

async function insertAged(target: Db, id: string, tenant: string | null, secondsAgo: number): Promise<void> {
  await target.query(
    `INSERT INTO provider_call_events (id, tenant, stage, provider, model, input_tokens, units, unit, estimated, outcome, created_at)
     VALUES ($1, $2, 'embed_query', 'dashscope', 'text-embedding-v4', 7, 1, 'calls', true, 'ok',
             now() - make_interval(secs => $3))`,
    [id, tenant, secondsAgo],
  )
}

test("the admin read spans all tenants, withholds rows younger than 120 seconds and pages by keyset without gaps or repeats", async () => {
  db = await openDb()
  await insertAged(db, "pce_1", "tenant-a", 600)
  await insertAged(db, "pce_2", null, 500)
  await insertAged(db, "pce_3", "tenant-b", 400)
  await insertAged(db, "pce_fresh", "tenant-a", 10)

  const first = await listProviderCallEvents(db, { limit: 2 })
  expect(first.events.map((event) => event.id)).toEqual(["pce_1", "pce_2"])
  expect(first.events[0]).toMatchObject({
    tenant: "tenant-a", stage: "embed_query", provider: "dashscope", model: "text-embedding-v4",
    inputTokens: 7, outputTokens: null, totalTokens: null, units: 1, unit: "calls", estimated: true,
    outcome: "ok", client: null, requestId: null, jobId: null,
  })
  expect(first.events[0]?.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/)
  expect(first.events[1]?.tenant).toBeNull()

  const second = await listProviderCallEvents(db, { after: first.nextCursor!, limit: 2 })
  expect(second.events.map((event) => event.id)).toEqual(["pce_3"])
  const caughtUp = await listProviderCallEvents(db, { after: second.nextCursor!, limit: 2 })
  expect(caughtUp).toEqual({ events: [], nextCursor: second.nextCursor })

  await db.query("UPDATE provider_call_events SET created_at = now() - interval '121 seconds' WHERE id = 'pce_fresh'")
  const later = await listProviderCallEvents(db, { after: second.nextCursor!, limit: 2 })
  expect(later.events.map((event) => event.id)).toEqual(["pce_fresh"])

  expect(await listProviderCallEvents(db, { limit: 10 })).toMatchObject({ nextCursor: expect.any(String) })
  await expect(listProviderCallEvents(db, { limit: 1_001 })).rejects.toMatchObject({ status: 422 })
  await expect(listProviderCallEvents(db, { limit: 0 })).rejects.toMatchObject({ status: 422 })
  await expect(listProviderCallEvents(db, { after: "forged!", limit: 10 })).rejects.toMatchObject({ status: 422 })
})

test("the admin read sees all tenants even when called inside a tenant scope", async () => {
  db = await openDb()
  await insertAged(db, "pce_a", "tenant-a", 600)
  await insertAged(db, "pce_b", "tenant-b", 600)
  const page = await runInTenantScope("tenant-a", () => listProviderCallEvents(db!, { limit: 10 }))
  expect(page.events.map((event) => event.id).sort()).toEqual(["pce_a", "pce_b"])
})

test("retention deletes rows older than 400 days and keeps newer ones", async () => {
  db = await openDb()
  const day = 24 * 60 * 60
  await insertAged(db, "pce_old", "tenant-a", (PROVIDER_CALL_RETENTION_DAYS + 1) * day)
  await insertAged(db, "pce_old_untenanted", null, (PROVIDER_CALL_RETENTION_DAYS + 30) * day)
  await insertAged(db, "pce_recent", "tenant-a", (PROVIDER_CALL_RETENTION_DAYS - 1) * day)

  expect(await sweepExpiredProviderCallEvents(db)).toBe(2)

  const left = await db.query<{ readonly id: string }>("SELECT id FROM provider_call_events")
  expect(left.rows.map((row) => row.id)).toEqual(["pce_recent"])
  expect(await sweepExpiredProviderCallEvents(db)).toBe(0)
})

test("calls recorded before the database is attached are written once it is", async () => {
  db = await openDb()
  const recorder = createProviderCallEventRecorder(undefined, { flushIntervalMs: 60_000 })
  recorder.record({ ...CALL, stage: "other" })
  await recorder.flush()
  expect(recorder.pending).toBe(1)
  recorder.attach(db)
  await recorder.flush()
  expect(recorder.pending).toBe(0)
  expect((await stored(db)).map((row) => row.stage)).toEqual(["other"])
  await recorder.close()
})

test("calls still buffered at shutdown without a database are dropped and counted without blocking shutdown", async () => {
  const recorder = createProviderCallEventRecorder(undefined, { flushIntervalMs: 60_000 })
  recorder.record(CALL)
  await recorder.close()
  expect(recorder.pending).toBe(0)
  expect(recorder.dropped).toBe(1)
})

test("the default expires_at of a reservation covers the longest model stream", () => {
  expect(DEFAULT_ADMISSION_TTL_SECONDS * 1000).toBeGreaterThan(STREAM_HARD_CAP_MS)
})
