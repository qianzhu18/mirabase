import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, expect, test, vi } from "vitest"

import { createNoopAnswerProvider } from "../adapters/llm.js"
import { createNoopReranker } from "../adapters/rerank.js"
import { KNOWLEDGE_APPEND_AUTHORIZATION } from "../authority/tier-policy.js"
import { createEntry } from "../entries/entries.js"
import type { Engine } from "../engine.js"
import { createEngine } from "../engine.js"
import { processUntilIdle } from "../ingest.js"
import { createProviderCallEventRecorder, type ProviderCallEventRecorder } from "../lifecycle/provider-call-events.js"
import { scriptedClassifier, scriptedDistiller, textParsers } from "./distill-test-support.js"

let root: string | undefined
let engine: Engine | undefined
let recorder: ProviderCallEventRecorder | undefined

afterEach(async () => {
  vi.unstubAllGlobals()
  await recorder?.close()
  await engine?.db.close()
  if (root !== undefined) rmSync(root, { recursive: true, force: true })
  engine = undefined
  recorder = undefined
  root = undefined
})

test("an ingest embedding request records one embed_index row with the correct tenant, job id and background client", async () => {
  vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init?: RequestInit) => {
    const input = (JSON.parse(String(init?.body)) as { input: string[] }).input
    return new Response(JSON.stringify({
      data: input.map((_, index) => ({ index, embedding: Array.from({ length: 1024 }, (__, at) => (at === index ? 1 : 0)) })),
      usage: { prompt_tokens: 17, total_tokens: 17 },
    }))
  }))
  root = mkdtempSync(join(tmpdir(), "mirabase-provider-call-context-"))
  recorder = createProviderCallEventRecorder(undefined, { flushIntervalMs: 60_000 })
  engine = await createEngine(
    {
      l0Dir: join(root, "l0"),
      env: {
        MIRABASE_EMBEDDING: "dashscope",
        DASHSCOPE_API_KEY: "test-key",
        MIRABASE_AUTO_SUMMARIZE: "off",
        MIRABASE_AUTO_CLASSIFY: "off",
        MIRABASE_AUTO_DISTILL: "off",
      },
    },
    {
      providerCalls: recorder,
      parsers: textParsers(),
      reranker: createNoopReranker(),
      answerer: createNoopAnswerProvider(),
      classifier: scriptedClassifier(),
      distiller: scriptedDistiller([]),
      snapshotter: {
        fetchPageHtml: () => Promise.resolve("<html></html>"),
        downloadImage: () => Promise.resolve(undefined),
      },
    },
  )
  recorder.attach(engine.db)

  await createEntry(
    engine,
    {
      input: { kind: "content", content: "周三把季度复盘的提纲写完了。" },
      source: { source_type: "note", tier: "knowledge" },
      options: { dedupe: false },
      idempotency_key: "provider-call-context",
    },
    KNOWLEDGE_APPEND_AUTHORIZATION,
  )
  await processUntilIdle(engine)
  await recorder.flush()

  const rows = await engine.db.query<{
    readonly tenant: string | null
    readonly stage: string
    readonly provider: string
    readonly model: string
    readonly total_tokens: number | null
    readonly client: string | null
    readonly job_id: string | null
  }>("SELECT tenant, stage, provider, model, total_tokens, client, job_id FROM provider_call_events")
  expect(rows.rows).toHaveLength(1)
  expect(rows.rows[0]).toMatchObject({
    tenant: engine.tenant,
    stage: "embed_index",
    provider: "dashscope",
    model: "text-embedding-v4",
    total_tokens: 17,
    client: "background",
  })
  const job = await engine.db.query<{ readonly stage: string }>("SELECT stage FROM jobs WHERE id = $1", [rows.rows[0]?.job_id])
  expect(job.rows[0]?.stage).toBe("index")
})
