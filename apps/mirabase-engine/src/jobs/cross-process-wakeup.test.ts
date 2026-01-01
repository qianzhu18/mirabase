import { spawn } from "node:child_process"
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

import { Client } from "pg"
import { afterEach, beforeEach, expect, test } from "vitest"

import { createHashEmbedder } from "../adapters/embedding.js"
import { createNoopAnswerProvider } from "../adapters/llm.js"
import type { ParserAdapters } from "@mirabase/document-parsing"
import { createNoopReranker } from "../adapters/rerank.js"
import type { Db } from "@mirabase/database"
import { connectPgNotificationConnection, type NotificationConnection } from "../db/db-pg.js"
import { createEngine, type Engine } from "../engine.js"
import { createEntry } from "../entries/entry-create.js"
import { insertJob } from "../ingest/enqueue.js"
import { KNOWLEDGE_APPEND_AUTHORIZATION } from "../authority/tier-policy.js"
import { backendPidOf, openSharedSchema, waitUntil, type SharedSchema } from "../testing/concurrency.js"
import { EXTENSION_SCHEMA, TEST_APP_PG_URL, quoteIdent } from "../testing/pg-test-config.js"

import { JOB_READY_CHANNEL, startJobReadyListener, type JobReadyListener } from "./wakeup-channel.js"
import { idleWaiterCount, wakeIdleWorkers } from "./wakeup.js"
import { startWorkerPool, type Worker } from "./worker-pool.js"

// Cross-process wake-up. The in-process signal (`wakeup.ts`) wakes only loops in its own process, so a job enqueued by
// a receiving process reaches the worker process through a database notification.
//
// The suite pins three facts: enqueueing sends the notification, and only at commit; a worker pool wakes within
// milliseconds when another OS process enqueues; a notification nobody hears only delays the job, because polling still
// claims it.
//
// The other process is a real OS process (`node -e` with `pg`). A second `Engine` in the same process shares the
// module-level waiter set of `wakeup.ts` and would wake without any database notification.

const ENGINE_PACKAGE_DIR = resolve(import.meta.dirname, "../..")

/**
 * Stands in for the receiving process: it writes the job row and sends the notification in one transaction. The
 * timestamp is taken after commit, so the measured latency excludes the child's startup.
 */
const REMOTE_ENQUEUE_SCRIPT = `
import { Client } from "pg"

const input = JSON.parse(process.argv[1])
const client = new Client({ connectionString: input.url })
await client.connect()
await client.query("SELECT set_config('search_path', $1, false)", [input.searchPath])
await client.query("BEGIN")
await client.query("SELECT set_config('mirabase.tenant', $1, true)", [input.tenant])
await client.query(
  "INSERT INTO jobs (id, tenant, entry_id, version_id, stage) VALUES ($1, $2, $3, $4, 'parse')",
  [input.jobId, input.tenant, input.entryId, input.versionId],
)
await client.query("SELECT pg_notify($1, '')", [input.channel])
await client.query("COMMIT")
process.stdout.write(String(Date.now()))
await client.end()
`

type RemoteEnqueueInput = {
  readonly url: string
  readonly searchPath: string
  readonly tenant: string
  readonly jobId: string
  readonly entryId: string
  readonly versionId: string
  readonly channel: string
}

/** @returns The moment the child process finished COMMIT, on the same host clock. */
function remoteEnqueue(input: RemoteEnqueueInput): Promise<number> {
  return new Promise<number>((settle, fail) => {
    const child = spawn(
      process.execPath,
      ["--input-type=module", "-e", REMOTE_ENQUEUE_SCRIPT, JSON.stringify(input)],
      { cwd: ENGINE_PACKAGE_DIR, stdio: ["ignore", "pipe", "pipe"] },
    )
    let out = ""
    let err = ""
    child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8")
    })
    child.stderr.on("data", (chunk: Buffer) => {
      err += chunk.toString("utf8")
    })
    child.on("error", fail)
    child.on("close", (code) => {
      const committedAt = Number(out.trim())
      // A failed child process must fail the test. Treating it as nothing enqueued would leave assertions that pass on
      // an empty queue.
      if (code !== 0 || !Number.isFinite(committedAt)) {
        fail(new Error(`远端入队进程失败（exit=${String(code)}）：stdout=${out} stderr=${err}`))
        return
      }
      settle(committedAt)
    })
  })
}

const TENANT = "tenant_wakeup_probe"

function stubParsers(): ParserAdapters {
  return {
    parseText: (text) => Promise.resolve({ content: text, format: "text" as const }),
    parseUrl: (url) => Promise.resolve({ content: url, format: "markdown" as const }),
    parseImage: () => Promise.resolve({ content: "图片", format: "text" as const }),
    parsePdf: () => Promise.resolve({ content: "PDF", format: "text" as const }),
    parseAudio: () => Promise.reject(new Error("audio unavailable")),
    parseRecord: () => Promise.resolve({ content: "record", format: "text" as const }),
    parseEvent: (name) => Promise.resolve({ title: name, content: name, format: "text" as const }),
  }
}

let schema: SharedSchema
let admin: Db
let engine: Engine
let schemaName: string
let searchPath: string
let l0Dir: string
let listeners: JobReadyListener[]
let connections: NotificationConnection[]
let probeClients: Client[]
let pools: Worker[]

beforeEach(async () => {
  listeners = []
  connections = []
  probeClients = []
  pools = []
  schema = await openSharedSchema()
  l0Dir = mkdtempSync(join(tmpdir(), "mirabase-wakeup-"))
  engine = await createEngine(
    { dataDir: schema.dataDir, l0Dir, env: {} },
    {
      tenant: TENANT,
      parsers: stubParsers(),
      embedder: createHashEmbedder(),
      reranker: createNoopReranker(),
      answerer: createNoopAnswerProvider(),
      snapshotter: {
        fetchPageHtml: () => Promise.resolve("<html></html>"),
        downloadImage: () => Promise.resolve(undefined),
      },
    },
  )
  schema.track(engine.db)
  admin = await schema.open()
  const current = await admin.query<{ readonly current_schema: string }>("SELECT current_schema()")
  schemaName = current.rows[0]?.current_schema ?? ""
  expect(schemaName).not.toBe("")
  searchPath = `${quoteIdent(schemaName)}, ${quoteIdent(EXTENSION_SCHEMA)}`
})

afterEach(async () => {
  for (const pool of pools) await pool.stop()
  for (const listener of listeners) await listener.stop()
  for (const connection of connections) await connection.close()
  for (const client of probeClients) await client.end()
  await schema.dispose()
  rmSync(l0Dir, { recursive: true, force: true })
})

function trackListener(listener: JobReadyListener): JobReadyListener {
  listeners.push(listener)
  return listener
}

/** Marker channel for the sender-side tests only; unrelated to the production channel. */
const PROBE_CHANNEL = "mirabase_job_ready_probe"

type ProbeListener = {
  /** Counts job notifications sent by the given backend only. */
  readonly jobReadyFrom: (senderPid: number) => number
  readonly markers: () => number
}

/**
 * Sender-side probe.
 *
 * It filters by the sender's backend pid: the wake-up channel is database-wide, so suites running in parallel would
 * break a "none before commit" assertion. It uses a bare `pg.Client` because the production interface deliberately does
 * not expose `processId`.
 */
async function openProbeListener(): Promise<ProbeListener> {
  const client = new Client({
    connectionString: TEST_APP_PG_URL,
    application_name: "mirabase-job-notify-probe",
  })
  await client.connect()
  probeClients.push(client)
  const senders: number[] = []
  let markers = 0
  // Not expected to fire; it keeps a connection blip from becoming an uncaught exception.
  client.on("error", (error: unknown) => {
    console.error("[cross-process-wakeup] probe listener error", error)
  })
  client.on("notification", (message) => {
    if (message.channel === JOB_READY_CHANNEL) senders.push(message.processId)
    else markers += 1
  })
  await client.query(`LISTEN ${JOB_READY_CHANNEL}`)
  await client.query(`LISTEN ${PROBE_CHANNEL}`)
  return {
    jobReadyFrom: (senderPid) => senders.filter((pid) => pid === senderPid).length,
    markers: () => markers,
  }
}

async function openListenerConnection(applicationName: string): Promise<NotificationConnection> {
  const connection = await connectPgNotificationConnection({
    url: TEST_APP_PG_URL,
    options: "",
    applicationName,
  })
  connections.push(connection)
  return connection
}

/** Accepts a real entry, then removes its parse job, so the version stays `accepted` and the queue is empty. */
async function acceptWithoutJob(): Promise<{ readonly entryId: string; readonly versionId: string }> {
  const receipt = await createEntry(
    engine,
    { input: { kind: "content", content: "# 跨进程唤醒\n受理在一个进程，认领在另一个。" }, source: { source_type: "note" } },
    KNOWLEDGE_APPEND_AUTHORIZATION,
  )
  await admin.query("DELETE FROM jobs WHERE version_id = $1", [receipt.version_id])
  const left = await admin.query<{ readonly count: number }>(
    "SELECT count(*)::int AS count FROM jobs WHERE status = 'queued'",
  )
  expect(left.rows[0]?.count).toBe(0)
  return { entryId: receipt.entry_id, versionId: receipt.version_id }
}

/** @returns The moment the job is observed leaving `queued`. */
async function waitForClaim(jobId: string): Promise<number> {
  let observedAt = 0
  await waitUntil(`job ${jobId} 被 worker 认领`, async () => {
    const result = await admin.query<{ readonly status: string }>("SELECT status FROM jobs WHERE id = $1", [jobId])
    const status = result.rows[0]?.status
    if (status === undefined || status === "queued") return false
    observedAt = Date.now()
    return true
  })
  return observedAt
}

/**
 * Waits until the worker loop is registered as idle (`idleWaiterCount()`), then lets it sleep for `soakMs`, so the
 * remaining sleep time is known.
 */
async function settleIntoSleep(soakMs: number): Promise<void> {
  await waitUntil("worker 循环进入退避睡眠", () => Promise.resolve(idleWaiterCount() === 1))
  const sleepingSince = Date.now()
  await waitUntil("睡够预定时长", () => Promise.resolve(Date.now() - sleepingSince >= soakMs))
}

test("insertJob notifies the wake-up channel and the notification is delivered only at COMMIT", async () => {
  const probe = await openProbeListener()
  // `engine.db` is one dedicated connection in the test setup, so this pid is the notifying backend.
  const senderPid = await backendPidOf(engine.db)

  await engine.db.transaction(async (tx) => {
    await insertJob(tx, { tenant: TENANT, entryId: "ent_probe", versionId: "ver_probe", stage: "parse" })
    // PostgreSQL delivers notifications in order, so a marker that arrives without the job notification proves the
    // latter is not sent yet. The marker goes through another connection and autocommits.
    const markersBefore = probe.markers()
    await admin.query(`SELECT pg_notify('${PROBE_CHANNEL}', '')`)
    await waitUntil("标记通知到达", () => Promise.resolve(probe.markers() > markersBefore))
    expect(probe.jobReadyFrom(senderPid)).toBe(0)
  })

  await waitUntil("提交后 job 通知到达", () => Promise.resolve(probe.jobReadyFrom(senderPid) > 0))
})

test("a rolled-back transaction sends no notification", async () => {
  const probe = await openProbeListener()
  const senderPid = await backendPidOf(engine.db)

  await expect(
    engine.db.transaction(async (tx) => {
      await insertJob(tx, { tenant: TENANT, entryId: "ent_rollback", versionId: "ver_rollback", stage: "parse" })
      throw new Error("入队之后翻车")
    }),
  ).rejects.toThrow("入队之后翻车")

  // The marker is sent after the rollback. It arrives and the job notification does not, so the notification was
  // discarded, not delayed.
  const markersBefore = probe.markers()
  await admin.query(`SELECT pg_notify('${PROBE_CHANNEL}', '')`)
  await waitUntil("标记通知到达", () => Promise.resolve(probe.markers() > markersBefore))
  expect(probe.jobReadyFrom(senderPid)).toBe(0)
})

// Floor equals cap: the first idle wait already sleeps this long.
const POLL_MS = 6_000
// Enqueue mid-sleep, so being woken and sleeping to the end are far apart.
const SOAK_MS = 2_500

test("a worker subscribed to the wake-up channel claims within milliseconds when another process enqueues", async () => {
  const { entryId, versionId } = await acceptWithoutJob()

  const wakeTimes: number[] = []
  trackListener(
    startJobReadyListener({
      connect: () => openListenerConnection("mirabase-job-notify-test-fast"),
      onJobReady: () => {
        wakeTimes.push(Date.now())
        wakeIdleWorkers()
      },
      reconnectFloorMs: 50,
    }),
  )
  // The self-check after subscribing counts as a wake-up; waiting for it lets the pool's sleep start clean.
  await waitUntil("监听器完成订阅", () => Promise.resolve(wakeTimes.length > 0))

  pools.push(
    startWorkerPool(engine, {
      count: 1,
      mediaCount: 0,
      enrichCount: 0,
      pollMs: POLL_MS,
      maxPollMs: POLL_MS,
      reclaim: () => Promise.resolve({ requeued: 0, failed: 0 }),
    }),
  )
  await settleIntoSleep(SOAK_MS)

  const jobId = "job_cross_process_fast"
  const committedAt = await remoteEnqueue({
    url: TEST_APP_PG_URL,
    searchPath,
    tenant: TENANT,
    jobId,
    entryId,
    versionId,
    channel: JOB_READY_CHANNEL,
  })

  // The primary check is the delivery of the notification: it excludes the claim transaction and stays stable under
  // host load.
  await waitUntil("提交后监听器被叫醒", () =>
    Promise.resolve(wakeTimes.some((at) => at >= committedAt)),
  )
  const wokenAt = wakeTimes.find((at) => at >= committedAt) ?? 0
  const wakeLatencyMs = wokenAt - committedAt
  const claimedAt = await waitForClaim(jobId)
  const claimLatencyMs = claimedAt - committedAt

  expect(wakeLatencyMs).toBeLessThan(1_000)
  // Asserts only that the claim did not wait a full sleep period. An absolute bound would fail under host load.
  expect(claimLatencyMs).toBeLessThan(POLL_MS)
  console.log(
    `[cross-process-wakeup] 订着通道：通知送达 ${wakeLatencyMs}ms / 首次认领 ${claimLatencyMs}ms（睡眠周期 ${POLL_MS}ms）`,
  )

  await waitUntil("版本到达 published", async () => {
    const result = await admin.query<{ readonly status: string }>("SELECT status FROM versions WHERE id = $1", [
      versionId,
    ])
    return result.rows[0]?.status === "published"
  })
}, 60_000)

test("without a listener the job is still claimed by polling, only later", async () => {
  const { entryId, versionId } = await acceptWithoutJob()

  // No listener here: the same as an unset `MIRABASE_JOB_NOTIFY_DATABASE_URL` or a dropped listener connection.
  pools.push(
    startWorkerPool(engine, {
      count: 1,
      mediaCount: 0,
      enrichCount: 0,
      pollMs: POLL_MS,
      maxPollMs: POLL_MS,
      reclaim: () => Promise.resolve({ requeued: 0, failed: 0 }),
    }),
  )
  await settleIntoSleep(SOAK_MS)

  const jobId = "job_cross_process_polled"
  const committedAt = await remoteEnqueue({
    url: TEST_APP_PG_URL,
    searchPath,
    tenant: TENANT,
    jobId,
    entryId,
    versionId,
    channel: JOB_READY_CHANNEL,
  })
  const claimedAt = await waitForClaim(jobId)
  const latencyMs = claimedAt - committedAt

  // The upper bound is the timeout of `waitForClaim`. The lower bound is the cost of an unheard notification: the job
  // waits for the poll.
  expect(latencyMs).toBeGreaterThan(500)
  console.log(`[cross-process-wakeup] 没人听见：首次认领延迟 ${latencyMs}ms（睡眠周期 ${POLL_MS}ms）`)

  await waitUntil("版本到达 published", async () => {
    const result = await admin.query<{ readonly status: string }>("SELECT status FROM versions WHERE id = $1", [
      versionId,
    ])
    return result.rows[0]?.status === "published"
  })
}, 60_000)

test("a killed listener connection reconnects and checks the queue once on resubscribing", async () => {
  const applicationName = "mirabase-job-notify-test-reconnect"
  let wakeups = 0
  trackListener(
    startJobReadyListener({
      connect: () => openListenerConnection(applicationName),
      onJobReady: () => {
        wakeups += 1
      },
      reconnectFloorMs: 50,
    }),
  )
  await waitUntil("首次订阅完成", () => Promise.resolve(wakeups > 0))

  const backendPids = async (): Promise<readonly number[]> => {
    const result = await admin.query<{ readonly pid: number }>(
      "SELECT pid FROM pg_stat_activity WHERE application_name = $1",
      [applicationName],
    )
    return result.rows.map((row) => row.pid)
  }
  const initial = await backendPids()
  expect(initial).toHaveLength(1)
  const firstPid = initial[0] ?? 0

  const wakeupsBeforeKill = wakeups
  await admin.query("SELECT pg_terminate_backend($1)", [firstPid])

  // Reconnection is detected by a new backend pid, not by waiting.
  await waitUntil("监听器换上新连接", async () => (await backendPids()).some((pid) => pid !== firstPid))
  // Resubscribing must check the queue once: notifications sent while disconnected are lost.
  await waitUntil("重连后自查了一次", () => Promise.resolve(wakeups > wakeupsBeforeKill))

  // The new connection also receives notifications.
  const wakeupsAfterReconnect = wakeups
  await admin.query("SELECT pg_notify($1, '')", [JOB_READY_CHANNEL])
  await waitUntil("新连接收到通知", () => Promise.resolve(wakeups > wakeupsAfterReconnect))
})

test("every INSERT INTO jobs in production code signals the wake-up", () => {
  const root = resolve(import.meta.dirname, "..")
  // `testing/` inserts job rows directly on purpose, and `migrations/` holds DDL and backfills, not runtime enqueues.
  const skipped = new Set(["testing", "migrations"])
  const offenders: string[] = []
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name)
      if (statSync(path).isDirectory()) {
        if (!skipped.has(name)) walk(path)
        continue
      }
      if (!name.endsWith(".ts") || name.endsWith(".test.ts")) continue
      const source = readFileSync(path, "utf8")
      if (source.includes("INSERT INTO jobs") && !source.includes("signalJobReady")) {
        offenders.push(path.slice(root.length + 1))
      }
    }
  }
  walk(root)
  expect(offenders).toEqual([])
})
