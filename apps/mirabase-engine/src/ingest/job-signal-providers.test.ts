import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, expect, test, vi } from "vitest"

import { createHashEmbedder, type Embedder } from "../adapters/embedding.js"
import type { EventClassifier, FactExtractor, InsightProvider } from "../adapters/llm.js"
import { createNoopAnswerProvider } from "../adapters/llm.js"
import { createNoopReranker } from "../adapters/rerank.js"
import { KNOWLEDGE_APPEND_AUTHORIZATION } from "../authority/tier-policy.js"
import { createEntry } from "../entries/entries.js"
import type { Engine } from "../engine.js"
import { createEngine } from "../engine.js"
import { processOneJob, processUntilIdle } from "../ingest.js"
import { scriptedClassifier, scriptedDistiller, textParsers } from "./distill-test-support.js"

// Cancel, delete and lease loss must stop paid calls: the job's abort signal reaches index embedding and the summarize
// / classify / distill model calls, not only the OCR and transcription host commands. Without it a cancelled job would
// finish embedding and be billed, stopped only by the fence at commit.
//
// The heartbeat interval is set to 50 ms: the heartbeat is what sees a cancel request and aborts the signal, and the
// default 15 seconds is too slow for a test.
vi.mock("../jobs/fencing.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../jobs/fencing.js")>()),
  HEARTBEAT_INTERVAL_MS: 50,
}))

let root: string | undefined
let engine: Engine | undefined

afterEach(async () => {
  await engine?.db.close()
  if (root !== undefined) rmSync(root, { recursive: true, force: true })
  engine = undefined
  root = undefined
})

const NOTE = `周六上午我把旧机房的备份磁带搬去了北郊仓库。\n下周一要核对恢复手册的第三步。\n${"这一段讲一件具体的事，句子完整，足够长，值得概括。".repeat(20)}`

async function write(content: string): Promise<string> {
  const receipt = await createEntry(
    engine!,
    {
      input: { kind: "content", content },
      source: { source_type: "note", tier: "knowledge" },
      options: { dedupe: false },
      idempotency_key: `job-signal-${Math.random()}`,
    },
    KNOWLEDGE_APPEND_AUTHORIZATION,
  )
  return receipt.entry_id
}

test("cancelling a running index job stops the in-flight embedding through the job signal and the job ends as cancelled", async () => {
  // An implementation that ignores the signal returns only after this long, which separates being stopped from
  // finishing by itself.
  const UNSIGNALLED_RETURN_MS = 5_000
  const base = createHashEmbedder()
  const calls: { signal: AbortSignal | undefined }[] = []
  let holdDocuments = false
  const embedder: Embedder = {
    model: base.model,
    embed(texts, kind, signal) {
      if (kind !== "document" || !holdDocuments) return base.embed(texts, kind, signal)
      calls.push({ signal })
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => resolve(base.embed(texts, kind)), UNSIGNALLED_RETURN_MS)
        signal?.addEventListener("abort", () => {
          clearTimeout(timer)
          reject(signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason)))
        }, { once: true })
      })
    },
  }
  root = mkdtempSync(join(tmpdir(), "mirabase-job-signal-index-"))
  engine = await createEngine(
    { l0Dir: join(root, "l0"), env: { MIRABASE_AUTO_SUMMARIZE: "off", MIRABASE_AUTO_CLASSIFY: "off" } },
    { parsers: textParsers(), embedder, reranker: createNoopReranker(), answerer: createNoopAnswerProvider() },
  )
  const entryId = await write(NOTE)
  for (let step = 0; step < 10; step += 1) {
    const queued = await engine.db.query("SELECT 1 FROM jobs WHERE entry_id = $1 AND stage = 'index' AND status = 'queued'", [entryId])
    if (queued.rows.length > 0) break
    await processOneJob(engine)
  }

  holdDocuments = true
  const running = processOneJob(engine)
  await vi.waitFor(() => expect(calls).toHaveLength(1), { timeout: 5_000 })
  const cancelledAt = Date.now()
  await engine.db.query("UPDATE jobs SET cancel_requested_at = now() WHERE entry_id = $1 AND stage = 'index' AND status = 'running'", [entryId])
  await running

  expect(calls[0]?.signal?.aborted).toBe(true)
  expect(Date.now() - cancelledAt).toBeLessThan(UNSIGNALLED_RETURN_MS)
  const job = await engine.db.query<{ status: string }>("SELECT status FROM jobs WHERE entry_id = $1 AND stage = 'index'", [entryId])
  expect(job.rows.map((row) => row.status)).toEqual(["cancelled"])
  const chunks = await engine.db.query("SELECT 1 FROM chunks WHERE entry_id = $1", [entryId])
  expect(chunks.rows).toHaveLength(0)
})

test("summarize, classify and distill model calls all receive the abort signal of their job", async () => {
  const seen: Record<string, AbortSignal | undefined> = {}
  const summarizer: InsightProvider = {
    configured: true,
    generateInsight: (_prompt, signal) => {
      seen["summarize"] = signal
      return Promise.resolve({ kind: "generated", text: "概要正文" })
    },
  }
  const classify = scriptedClassifier("personal")
  const classifier: EventClassifier = {
    configured: true,
    classifyEvents: (prompt, signal) => {
      seen["classify"] = signal
      return classify.classifyEvents(prompt)
    },
  }
  const distill = scriptedDistiller(["ok"])
  const distiller: FactExtractor = {
    configured: true,
    extractFacts: (prompt, signal) => {
      seen["distill"] = signal
      return distill.extractFacts(prompt)
    },
  }
  root = mkdtempSync(join(tmpdir(), "mirabase-job-signal-llm-"))
  engine = await createEngine(
    {
      l0Dir: join(root, "l0"),
      env: {
        MIRABASE_AUTO_SUMMARIZE_DELAY_SECONDS: "0",
        MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "0",
        MIRABASE_AUTO_DISTILL_DELAY_SECONDS: "0",
      },
    },
    {
      parsers: textParsers(),
      embedder: createHashEmbedder(),
      reranker: createNoopReranker(),
      answerer: createNoopAnswerProvider(),
      summarizer,
      classifier,
      distiller,
      snapshotter: {
        fetchPageHtml: () => Promise.resolve("<html></html>"),
        downloadImage: () => Promise.resolve(undefined),
      },
    },
  )
  await write(NOTE)
  await processUntilIdle(engine)

  expect(Object.keys(seen).sort()).toEqual(["classify", "distill", "summarize"])
  for (const signal of Object.values(seen)) expect(signal).toBeInstanceOf(AbortSignal)
})
