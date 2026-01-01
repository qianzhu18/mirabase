import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, expect, test } from "vitest"

import { createHashEmbedder } from "../adapters/embedding.js"
import type { EventClassifier, ExtractionResult, InsightProvider, InsightResult } from "../adapters/llm.js"
import { createNoopAnswerProvider } from "../adapters/llm.js"
import type { ParserAdapters } from "@mirabase/document-parsing"
import { createNoopReranker } from "../adapters/rerank.js"
import { createEntry } from "../entries/entries.js"
import type { Engine } from "../engine.js"
import { createEngine, withEngineTenant } from "../engine.js"
import { processUntilIdle } from "../ingest.js"
import { KNOWLEDGE_APPEND_AUTHORIZATION } from "../authority/tier-policy.js"

/**
 * Tenant source of the classify and summarize side stages.
 *
 * One hosted worker process serves all tenants: `processOneJob` wraps stage execution in
 * `runInTenantScope(job.tenant)`, while `engine.tenant` is a process constant fixed by `MIRABASE_TENANT` (the fallback
 * `tenant_local` when unset). The tenant must always be read from `job.tenant`.
 *
 * Other side stage tests run with the process tenant equal to the content tenant and pass even when the wrong one is
 * read. This test separates them: the process is `tenant_process` and the content is under `tenant_acme`. Reading the
 * wrong tenant raises no error; no rows are found and both stages end as `not_applicable`.
 */

function parsers(): ParserAdapters {
  return {
    parseText: (text) => Promise.resolve({ content: text, format: "text" }),
    parseUrl: (url) => Promise.resolve({ title: "URL", content: url, format: "markdown" }),
    parseImage: () => Promise.resolve({ content: "image", format: "text" }),
    parsePdf: () => Promise.resolve({ content: "pdf", format: "text" }),
    parseAudio: () => Promise.reject(new Error("audio unavailable")),
    parseRecord: (fields) => Promise.resolve({ content: JSON.stringify(fields), format: "text" }),
    parseEvent: (name) => Promise.resolve({ title: name, content: name, format: "text" }),
  }
}

type RecordingClassifier = EventClassifier & { readonly prompts: string[] }
type RecordingSummarizer = InsightProvider & { readonly prompts: string[] }

function recordingClassifier(): RecordingClassifier {
  const prompts: string[] = []
  return {
    prompts,
    classifyEvents: (prompt: string): Promise<ExtractionResult> => {
      prompts.push(prompt)
      const id = /"id":"([^"]+)"/.exec(prompt)?.[1] ?? "unknown"
      return Promise.resolve({
        kind: "generated",
        json: JSON.stringify({
          tags: [{
            rawEventId: id,
            collection: "notes",
            topics: ["测试"],
            contentRole: "inspiration",
            userRelation: "personal",
            relationReason: "用户自己写的",
            confidence: 0.42,
          }],
        }),
      })
    },
  }
}

function recordingSummarizer(): RecordingSummarizer {
  const prompts: string[] = []
  return {
    prompts,
    configured: true,
    generateInsight: (prompt: string): Promise<InsightResult> => {
      prompts.push(prompt)
      return Promise.resolve({ kind: "generated", text: "一段概要" })
    },
  }
}

const PROCESS_TENANT = "tenant_process"
const CONTENT_TENANT = "tenant_acme"

let root: string | undefined
let engine: Engine | undefined
let classifier: RecordingClassifier
let summarizer: RecordingSummarizer

afterEach(async () => {
  await engine?.db.close()
  if (root !== undefined) rmSync(root, { recursive: true, force: true })
  engine = undefined
  root = undefined
})

async function createProcessEngine(): Promise<Engine> {
  root = mkdtempSync(join(tmpdir(), "mirabase-side-stage-tenant-"))
  classifier = recordingClassifier()
  summarizer = recordingSummarizer()
  return createEngine(
    {
      l0Dir: join(root, "l0"),
      env: {
        MIRABASE_TENANT: PROCESS_TENANT,
        MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "0",
        MIRABASE_AUTO_SUMMARIZE_DELAY_SECONDS: "0",
      },
    },
    {
      parsers: parsers(),
      embedder: createHashEmbedder(),
      reranker: createNoopReranker(),
      answerer: createNoopAnswerProvider(),
      classifier,
      summarizer,
      snapshotter: {
        fetchPageHtml: () => Promise.resolve("<html></html>"),
        downloadImage: () => Promise.resolve(undefined),
      },
    },
  )
}

test("summary and classification are produced when the process tenant differs from the content tenant", async () => {
  engine = await createProcessEngine()
  const scoped = withEngineTenant(engine, CONTENT_TENANT)
  const receipt = await createEntry(
    scoped,
    {
      // Long enough: notes below `MIN_SUMMARY_CHARS` are not summarized.
      input: { kind: "content", content: "一段值得概括也值得分类的正文，够长到能产出结果。".repeat(20) },
      source: { source_type: "note", tier: "knowledge" },
      options: { dedupe: false },
      idempotency_key: "side-stage-tenant-1",
    },
    KNOWLEDGE_APPEND_AUTHORIZATION,
  )
  const entryId = receipt.entry_id

  // Run the queue with the process engine, as the worker does (claims cross tenants, then narrow to job.tenant).
  // Passing `scoped` would hide the bug.
  await processUntilIdle(engine)

  const jobs = await scoped.db.query<{ readonly stage: string; readonly status: string }>(
    "SELECT stage, status FROM jobs WHERE entry_id = $1 AND stage IN ('classify','summarize') ORDER BY stage",
    [entryId],
  )
  expect(jobs.rows.map((row) => `${row.stage}:${row.status}`)).toEqual(["classify:done", "summarize:done"])

  expect(summarizer.prompts.length).toBe(1)
  const summary = await scoped.db.query<{ readonly summary: string | null }>(
    "SELECT summary FROM entries WHERE id = $1",
    [entryId],
  )
  expect(summary.rows[0]?.summary).toBe("一段概要")

  expect(classifier.prompts.length).toBe(1)
  const tags = await scoped.db.query<{ readonly collection: string }>(
    "SELECT collection FROM event_tags WHERE entry_id = $1",
    [entryId],
  )
  expect(tags.rows[0]?.collection).toBe("notes")
})
