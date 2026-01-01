import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, expect, test } from "vitest"

import type { ParserAdapters } from "@mirabase/document-parsing"
import { createHashEmbedder } from "../adapters/embedding.js"
import type { EventClassifier, ExtractionResult, InsightProvider, InsightResult } from "../adapters/llm.js"
import { createNoopAnswerProvider } from "../adapters/llm.js"
import { createNoopReranker } from "../adapters/rerank.js"
import { KNOWLEDGE_APPEND_AUTHORIZATION } from "../authority/tier-policy.js"
import { createEntry, updateEntry } from "../entries/entries.js"
import type { Engine } from "../engine.js"
import { createEngine } from "../engine.js"
import { processUntilIdle } from "../ingest.js"
import { MAX_JOB_ATTEMPTS } from "../jobs/fencing.js"
import { MIN_SUMMARY_CHARS } from "./side-stage-policy.js"

type Mode = "ok" | "fail" | "rate_limited"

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

function scripted(script: readonly Mode[]): { next(): Mode; readonly calls: () => number } {
  let call = 0
  return {
    next() {
      const mode = script[Math.min(call, script.length - 1)] ?? "ok"
      call += 1
      return mode
    },
    calls: () => call,
  }
}

type Recording<T> = T & { readonly prompts: string[] }

function summarizer(script: readonly Mode[]): Recording<InsightProvider> {
  const prompts: string[] = []
  const plan = scripted(script)
  return {
    prompts,
    configured: true,
    generateInsight: (prompt: string): Promise<InsightResult> => {
      prompts.push(prompt)
      const mode = plan.next()
      if (mode === "ok") return Promise.resolve({ kind: "generated", text: `概要#${prompts.length}` })
      return Promise.resolve({ kind: "failed", reason: mode === "rate_limited" ? "llm status 429" : "llm status 503" })
    },
  }
}

function classifier(script: readonly Mode[]): Recording<EventClassifier> {
  const prompts: string[] = []
  const plan = scripted(script)
  return {
    prompts,
    configured: true,
    classifyEvents: (prompt: string): Promise<ExtractionResult> => {
      prompts.push(prompt)
      const mode = plan.next()
      if (mode !== "ok") {
        return Promise.resolve({ kind: "failed", reason: mode === "rate_limited" ? "llm status 429" : "llm status 503" })
      }
      const id = /"id":"([^"]+)"/.exec(prompt)?.[1] ?? "unknown"
      return Promise.resolve({
        kind: "generated",
        json: JSON.stringify({ tags: [{
          rawEventId: id, collection: "notes", topics: ["t"], contentRole: "authored",
          userRelation: "personal", relationReason: "第一人称", confidence: 0.9,
        }] }),
      })
    },
  }
}

let root: string | undefined
let engine: Engine | undefined

afterEach(async () => {
  await engine?.db.close()
  if (root !== undefined) rmSync(root, { recursive: true, force: true })
  engine = undefined
  root = undefined
})

async function start(options: {
  readonly summarize?: readonly Mode[]
  readonly classify?: readonly Mode[]
}): Promise<{ readonly summarizer: Recording<InsightProvider>; readonly classifier: Recording<EventClassifier> }> {
  root = mkdtempSync(join(tmpdir(), "mirabase-side-stage-"))
  const summary = summarizer(options.summarize ?? ["ok"])
  const classify = classifier(options.classify ?? ["ok"])
  engine = await createEngine(
    {
      l0Dir: join(root, "l0"),
      env: { MIRABASE_AUTO_SUMMARIZE_DELAY_SECONDS: "0", MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "0" },
    },
    {
      parsers: parsers(),
      embedder: createHashEmbedder(),
      reranker: createNoopReranker(),
      answerer: createNoopAnswerProvider(),
      summarizer: summary,
      classifier: classify,
      snapshotter: {
        fetchPageHtml: () => Promise.resolve("<html></html>"),
        downloadImage: () => Promise.resolve(undefined),
      },
    },
  )
  return { summarizer: summary, classifier: classify }
}

function longText(topic: string): string {
  return `${topic}。这是一段完整的正文，讲清楚来龙去脉与结论。`.repeat(Math.ceil(MIN_SUMMARY_CHARS / 10))
}

async function write(content: string, key: string, sourceType = "note"): Promise<string> {
  const receipt = await createEntry(
    engine!,
    {
      input: { kind: "content", content },
      source: { source_type: sourceType, tier: "knowledge" },
      options: { dedupe: false },
      idempotency_key: key,
    },
    KNOWLEDGE_APPEND_AUTHORIZATION,
  )
  return receipt.entry_id
}

async function rewrite(entryId: string, content: string): Promise<void> {
  const current = await engine!.db.query<{ latest_version_id: string }>(
    "SELECT latest_version_id FROM entries WHERE id = $1",
    [entryId],
  )
  await updateEntry(
    engine!,
    entryId,
    {
      operation: "replace",
      base_version_id: current.rows[0]!.latest_version_id,
      input: { kind: "content", content },
      source: { source_type: "note", tier: "knowledge" },
    },
    KNOWLEDGE_APPEND_AUTHORIZATION,
  )
}

type SideJob = { status: string; attempts: number; retry_in_seconds: number | null }

async function sideJob(entryId: string, stage: "summarize" | "classify"): Promise<SideJob> {
  const result = await engine!.db.query<SideJob>(
    `SELECT status, attempts,
            CASE WHEN status = 'queued' THEN extract(epoch FROM run_after - now())::float8 END AS retry_in_seconds
       FROM jobs WHERE entry_id = $1 AND stage = $2
      ORDER BY created_at DESC LIMIT 1`,
    [entryId, stage],
  )
  return result.rows[0]!
}

/** Makes a side stage job in backoff runnable now. */
async function expireBackoff(entryId: string): Promise<void> {
  await engine!.db.query(
    "UPDATE jobs SET run_after = now() WHERE entry_id = $1 AND status = 'queued' AND stage IN ('summarize', 'classify')",
    [entryId],
  )
}

async function summaryOf(entryId: string): Promise<string | null> {
  const result = await engine!.db.query<{ summary: string | null }>("SELECT summary FROM entries WHERE id = $1", [entryId])
  return result.rows[0]?.summary ?? null
}

async function classified(entryId: string): Promise<boolean> {
  const result = await engine!.db.query<{ count: number }>(
    "SELECT count(*)::int AS count FROM event_tags WHERE entry_id = $1",
    [entryId],
  )
  return (result.rows[0]?.count ?? 0) > 0
}

test("summary: after one model failure the job is rescheduled with backoff and the next run produces the summary", async () => {
  const { summarizer: model } = await start({ summarize: ["fail", "ok"] })
  const entryId = await write(longText("讲苹果"), "retry-sum-1")
  await processUntilIdle(engine!)

  const afterFailure = await sideJob(entryId, "summarize")
  expect(afterFailure.status).toBe("queued")
  expect(afterFailure.attempts).toBe(1)
  // Backoff is in minutes, not a seconds-scale 2^n: model-side failures do not recover within seconds.
  expect(afterFailure.retry_in_seconds).toBeGreaterThan(30)
  expect(await summaryOf(entryId)).toBeNull()

  await expireBackoff(entryId)
  await processUntilIdle(engine!)
  expect(model.prompts.length).toBe(2)
  expect(await summaryOf(entryId)).toBe("概要#2")
  expect((await sideJob(entryId, "summarize")).status).toBe("done")
})

test("summary: repeated failure is bounded, the job ends as failed and the content stays published", async () => {
  const { summarizer: model } = await start({ summarize: ["fail"] })
  const entryId = await write(longText("讲梨"), "retry-sum-2")
  for (let round = 0; round < MAX_JOB_ATTEMPTS + 2; round += 1) {
    await processUntilIdle(engine!)
    await expireBackoff(entryId)
  }
  expect(model.prompts.length).toBe(MAX_JOB_ATTEMPTS)
  expect((await sideJob(entryId, "summarize")).status).toBe("failed")
  const version = await engine!.db.query<{ status: string }>(
    "SELECT v.status FROM versions v JOIN entries e ON e.current_version_id = v.id WHERE e.id = $1",
    [entryId],
  )
  expect(version.rows[0]?.status).toBe("published")
})

test("summary: an upstream 429 takes the rate limit path, consumes no attempts and waits at least one quota window", async () => {
  await start({ summarize: ["rate_limited", "ok"] })
  const entryId = await write(longText("讲桃"), "retry-sum-429")
  await processUntilIdle(engine!)
  const job = await sideJob(entryId, "summarize")
  expect(job.status).toBe("queued")
  expect(job.attempts).toBe(0)
  expect(job.retry_in_seconds).toBeGreaterThan(60)
  await expireBackoff(entryId)
  await processUntilIdle(engine!)
  expect(await summaryOf(entryId)).not.toBeNull()
})

test("classification: after one model failure the job is rescheduled with backoff and the next run classifies", async () => {
  const { classifier: model } = await start({ classify: ["fail", "ok"] })
  const entryId = await write(longText("讲葡萄"), "retry-cls-1")
  await processUntilIdle(engine!)
  const afterFailure = await sideJob(entryId, "classify")
  expect(afterFailure.status).toBe("queued")
  expect(afterFailure.attempts).toBe(1)
  expect(await classified(entryId)).toBe(false)

  await expireBackoff(entryId)
  await processUntilIdle(engine!)
  expect(model.prompts.length).toBe(2)
  expect(await classified(entryId)).toBe(true)
  expect((await sideJob(entryId, "classify")).status).toBe("done")
})

test("when a new version changes the text and no new summary is produced, the old summary does not stay on the new version", async () => {
  await start({ summarize: ["ok", "fail"] })
  const entryId = await write(longText("第一版讲苹果"), "stale-sum-1")
  await processUntilIdle(engine!)
  expect(await summaryOf(entryId)).toBe("概要#1")

  await rewrite(entryId, longText("第二版完全改成讲香蕉"))
  await processUntilIdle(engine!)
  expect(await summaryOf(entryId)).toBeNull()
})

test("a new version with unchanged text keeps its summary", async () => {
  const { summarizer: model } = await start({ summarize: ["ok"] })
  const entryId = await write(longText("同一段正文"), "stale-sum-2")
  await processUntilIdle(engine!)
  await rewrite(entryId, longText("同一段正文"))
  await processUntilIdle(engine!)
  expect(model.prompts.length).toBe(1)
  expect(await summaryOf(entryId)).toBe("概要#1")
})

test("summary windows of a long text sample the whole text, and the prompt does not claim the text has only 8 parts", async () => {
  const { summarizer: model } = await start({ summarize: ["ok"] })
  // Every sentence carries its section number, so any excerpt shows where in the text it comes from.
  const sections = Array.from({ length: 30 }, (_, index) => `【第${index + 1}节】讲这一节的内容。`.repeat(300))
  const entryId = await write(sections.join("\n\n"), "window-sum-1")
  await processUntilIdle(engine!)

  expect(await summaryOf(entryId)).not.toBeNull()
  const windowPrompts = model.prompts.slice(0, -1)
  const all = windowPrompts.join("\n")
  // Sampling must cover the start, middle and end, not only the first 32,000 characters (about section 8).
  const seen = [...all.matchAll(/【第(\d+)节】/gu)].map((match) => Number(match[1]))
  expect(Math.min(...seen)).toBe(1)
  expect(Math.max(...seen)).toBe(30)
  expect(seen.some((section) => section >= 12 && section <= 19)).toBe(true)
  // The window prompt states that it is a sample.
  for (const prompt of windowPrompts) expect(prompt).not.toMatch(/按顺序拆分后的第 \d+\/\d+ 段/u)
  expect(windowPrompts.every((prompt) => /excerpt \(part \d+ of \d+, ~\d+%/u.test(prompt))).toBe(true)
  expect(model.prompts.at(-1)).toMatch(/evenly sampled from \d+ parts; parts not shown are missing/u)
})

test("an owner note mirror (user_note) gets neither summary nor classification", async () => {
  const { summarizer: summary, classifier: classify } = await start({})
  const entryId = await write(`《某文章》\n\n> 划线的一句话\n\n${longText("我的备注")}`, "skip-note-1", "user_note")
  await processUntilIdle(engine!)
  expect(summary.prompts.length).toBe(0)
  expect(classify.prompts.length).toBe(0)
  expect(await summaryOf(entryId)).toBeNull()
})

test("a bare link (text is a single URL) gets neither summary nor classification", async () => {
  const { summarizer: summary, classifier: classify } = await start({})
  await write("https://mp.weixin.qq.com/s/AbCdEf", "skip-url-1", "web")
  await processUntilIdle(engine!)
  expect(summary.prompts.length).toBe(0)
  expect(classify.prompts.length).toBe(0)
})

test("a short note gets no summary but is still classified", async () => {
  const { summarizer: summary, classifier: classify } = await start({})
  const entryId = await write("明天上午十点给王老师回电话，确认下周的讲座安排。", "skip-short-1")
  await processUntilIdle(engine!)
  expect(summary.prompts.length).toBe(0)
  expect(classify.prompts.length).toBe(1)
  expect(await classified(entryId)).toBe(true)
})

test("an article without canonical_url is attributed as external material after auto-classification, not as the user's own writing", async () => {
  await start({})
  const entryId = await write(`作者写道：我在东京住了三年，今年查出了糖尿病。${longText("文章正文")}`, "attr-wechat-1", "wechat_article")
  await processUntilIdle(engine!)
  const tag = await engine!.db.query<{ content_role: string; user_relation: string }>(
    "SELECT content_role, user_relation FROM event_tags WHERE entry_id = $1",
    [entryId],
  )
  expect(tag.rows[0]).toEqual({ content_role: "consumed", user_relation: "external" })
})
