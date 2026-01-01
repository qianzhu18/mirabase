import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import type { Db } from "@mirabase/database"
import { afterEach, beforeEach, expect, test } from "vitest"

import { createHashEmbedder } from "../adapters/embedding.js"
import { createNoopAnswerProvider } from "../adapters/llm.js"
import { createNoopReranker } from "../adapters/rerank.js"
import { KNOWLEDGE_APPEND_AUTHORIZATION } from "../authority/tier-policy.js"
import { createEntry } from "../entries/entries.js"
import type { Engine } from "../engine.js"
import { bindDbToTenant, createEngine } from "../engine.js"
import { processUntilIdle } from "../ingest.js"
import {
  backendPidOf,
  lockWaitingPids,
  openSharedSchema,
  trackSettled,
  waitUntil,
  type SharedSchema,
} from "../testing/concurrency.js"
import { readTenantDistillPause, writeTenantDistillPause } from "./distill-pause.js"
import { scriptedClassifier, scriptedDistiller, textParsers } from "./distill-test-support.js"
import { scheduleDistillAfterPublish } from "./stage-distill.js"

let schema: SharedSchema
let l0Dir: string
let engine: Engine
let writer: Db
let poller: Db

beforeEach(async () => {
  schema = await openSharedSchema()
  l0Dir = mkdtempSync(join(tmpdir(), "mirabase-distill-pause-race-"))
  engine = await createEngine(
    {
      dataDir: schema.dataDir,
      l0Dir,
      env: {
        MIRABASE_AUTO_SUMMARIZE: "off",
        MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "0",
        MIRABASE_AUTO_DISTILL_DELAY_SECONDS: "0",
      },
    },
    {
      parsers: textParsers(),
      embedder: createHashEmbedder(),
      reranker: createNoopReranker(),
      answerer: createNoopAnswerProvider(),
      classifier: scriptedClassifier("personal"),
      distiller: scriptedDistiller(["ok"]),
      snapshotter: {
        fetchPageHtml: () => Promise.resolve("<html></html>"),
        downloadImage: () => Promise.resolve(undefined),
      },
    },
  )
  schema.track(engine.db)
  writer = bindDbToTenant(await schema.open(), engine.tenant)
  poller = await schema.open()
})

afterEach(async () => {
  await schema.dispose()
  rmSync(l0Dir, { recursive: true, force: true })
})

test("lifting the pause early while a publish is enqueueing distillation waits for the commit and moves the new job forward too", async () => {
  const receipt = await createEntry(
    engine,
    {
      input: { kind: "content", content: "周六上午我把旧机房的备份磁带搬去了北郊仓库。\n下周一要核对恢复手册的第三步。" },
      source: { source_type: "note", tier: "knowledge" },
      options: { dedupe: false },
      idempotency_key: "pause-race",
    },
    KNOWLEDGE_APPEND_AUTHORIZATION,
  )
  const entryId = receipt.entry_id
  await processUntilIdle(engine)
  const current = await engine.db.query<{ current_version_id: string; until: string }>(
    `SELECT current_version_id,
            to_char((now() + interval '30 days') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS until
       FROM entries WHERE id = $1`,
    [entryId],
  )
  const { current_version_id: versionId, until } = current.rows[0]!
  await writeTenantDistillPause(engine.db, engine.tenant, until)

  const writerPid = await backendPidOf(writer)
  let release: ReturnType<typeof trackSettled<unknown>> | undefined
  await engine.db.transaction(async (tx) => {
    await scheduleDistillAfterPublish(tx, engine, { tenant: engine.tenant, entryId, versionId })
    release = trackSettled(writeTenantDistillPause(writer, engine.tenant, null))
    await waitUntil("解除暂停跑完或卡在锁上", async () =>
      release!.settled() || (await lockWaitingPids(poller, [writerPid])).length > 0)
  })
  await release!.promise

  expect((await readTenantDistillPause(engine.db, engine.tenant)).paused).toBe(false)
  const queued = await engine.db.query<{ wait: number }>(
    `SELECT extract(epoch FROM run_after - now())::float8 AS wait
       FROM jobs WHERE entry_id = $1 AND stage = 'distill' AND status = 'queued'`,
    [entryId],
  )
  expect(queued.rows).toHaveLength(1)
  expect(queued.rows[0]!.wait).toBeLessThan(60)
})
