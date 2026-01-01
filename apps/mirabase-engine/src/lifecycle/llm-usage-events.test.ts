import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, expect, test } from "vitest"

import { createHashEmbedder } from "../adapters/embedding.js"
import { createNoopAnswerProvider } from "../adapters/llm.js"
import { createNoopReranker } from "../adapters/rerank.js"
import { KNOWLEDGE_APPEND_AUTHORIZATION } from "../authority/tier-policy.js"
import { createEntry } from "../entries/entries.js"
import type { Engine } from "../engine.js"
import { createEngine } from "../engine.js"
import { processUntilIdle } from "../ingest.js"
import { scriptedClassifier, scriptedDistiller, textParsers } from "../ingest/distill-test-support.js"
import { createMirabaseTenantLifecyclePort } from "../tenancy/tenant-lifecycle.js"

// End to end: after the `distill` stage calls the model and records a usage row, the lifecycle read returns it only
// once the delay window has passed, with values identical to the ledger.

let root: string | undefined
let engine: Engine | undefined

afterEach(async () => {
  await engine?.db.close()
  if (root !== undefined) rmSync(root, { recursive: true, force: true })
  engine = undefined
  root = undefined
})

test("a usage row from distillation appears in the read after 120 seconds with the ledger's values", async () => {
  root = mkdtempSync(join(tmpdir(), "mirabase-usage-feed-"))
  const distiller = scriptedDistiller(["ok"])
  engine = await createEngine(
    {
      l0Dir: join(root, "l0"),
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
      classifier: scriptedClassifier(),
      distiller,
      snapshotter: {
        fetchPageHtml: () => Promise.resolve("<html></html>"),
        downloadImage: () => Promise.resolve(undefined),
      },
    },
  )
  await createEntry(
    engine,
    {
      input: { kind: "content", content: "周六上午我把旧机房的备份磁带搬去了北郊仓库。\n下周一要核对恢复手册的第三步。" },
      source: { source_type: "note", tier: "knowledge" },
      options: { dedupe: false },
      idempotency_key: "usage-feed-distill",
    },
    KNOWLEDGE_APPEND_AUTHORIZATION,
  )
  await processUntilIdle(engine)
  expect(distiller.prompts).toHaveLength(1)

  const tenantId = engine.tenant
  const port = createMirabaseTenantLifecyclePort(engine)
  const fresh = await port.listLlmUsageEvents({ tenantId, limit: 10 })
  expect(fresh).toEqual({ tenantId, events: [], nextCursor: null })

  await engine.db.query("UPDATE llm_usage_events SET created_at = created_at - interval '121 seconds'")
  const ledger = await engine.db.query<{
    readonly id: string
    readonly job_id: string
    readonly model_calls: number
    readonly prompt_chars: number
    readonly completion_chars: number
    readonly estimated_tokens: number
    readonly created_at: string
  }>(
    `SELECT id, job_id, model_calls, prompt_chars, completion_chars, estimated_tokens,
            to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at
       FROM llm_usage_events`,
  )
  expect(ledger.rows).toHaveLength(1)
  const row = ledger.rows[0]!

  const aged = await port.listLlmUsageEvents({ tenantId, limit: 10 })
  expect(aged.tenantId).toBe(tenantId)
  expect(aged.events).toEqual([{
    id: row.id,
    stage: "distill",
    jobId: row.job_id,
    modelCalls: 1,
    promptChars: row.prompt_chars,
    completionChars: row.completion_chars,
    estimatedTokens: row.estimated_tokens,
    mediaMs: 0,
    createdAt: row.created_at,
  }])
  expect(row.estimated_tokens).toBeGreaterThan(0)
  expect(aged.nextCursor).not.toBeNull()
  expect(await port.listLlmUsageEvents({ tenantId, after: aged.nextCursor!, limit: 10 }))
    .toEqual({ tenantId, events: [], nextCursor: aged.nextCursor })
  expect((await port.listLlmUsageEvents({ tenantId: "tenant-someone-else", limit: 10 })).events).toEqual([])
})
