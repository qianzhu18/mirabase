import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, expect, test } from "vitest"

import { createHashEmbedder } from "../adapters/embedding.js"
import type { EventClassifier, ExtractionResult } from "../adapters/llm.js"
import { createNoopAnswerProvider } from "../adapters/llm.js"
import type { ParserAdapters } from "@mirabase/document-parsing"
import { createNoopReranker } from "../adapters/rerank.js"
import { createEntry, updateEntry } from "../entries/entries.js"
import type { Engine } from "../engine.js"
import { createEngine } from "../engine.js"
import { processUntilIdle } from "../ingest.js"
import { KNOWLEDGE_APPEND_AUTHORIZATION } from "../authority/tier-policy.js"
import { autoClassifyDelaySeconds, autoClassifyEnabled } from "./stage-classify.js"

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

function recordingClassifier(collection = "notes"): RecordingClassifier {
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
            collection,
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

let root: string | undefined
let engine: Engine | undefined
let classifier: RecordingClassifier

async function createEngineWith(env: Readonly<Record<string, string | undefined>>): Promise<Engine> {
  root = mkdtempSync(join(tmpdir(), "mirabase-classify-"))
  classifier = recordingClassifier()
  return createEngine(
    { l0Dir: join(root, "l0"), env },
    {
      parsers: parsers(),
      embedder: createHashEmbedder(),
      reranker: createNoopReranker(),
      answerer: createNoopAnswerProvider(),
      classifier,
      snapshotter: {
        fetchPageHtml: () => Promise.resolve("<html></html>"),
        downloadImage: () => Promise.resolve(undefined),
      },
    },
  )
}

afterEach(async () => {
  // Pure-function tests build no engine, so cleanup must tolerate an unopened database.
  await engine?.db.close()
  if (root !== undefined) rmSync(root, { recursive: true, force: true })
  engine = undefined
  root = undefined
})

async function write(content: string, idempotencyKey: string): Promise<string> {
  const receipt = await createEntry(
    engine!,
    {
      input: { kind: "content", content },
      source: { source_type: "note", tier: "knowledge" },
      options: { dedupe: false },
      idempotency_key: idempotencyKey,
    },
    KNOWLEDGE_APPEND_AUTHORIZATION,
  )
  return receipt.entry_id
}

async function classifyJobs(entryId: string): Promise<readonly { status: string; version_id: string }[]> {
  const result = await engine!.db.query<{ status: string; version_id: string }>(
    "SELECT status, version_id FROM jobs WHERE entry_id = $1 AND stage = 'classify' ORDER BY created_at",
    [entryId],
  )
  return result.rows
}

test("parses the switch and delay: on by default, 90 seconds by default, invalid values fall back to the defaults", () => {
  expect(autoClassifyEnabled({})).toBe(true)
  expect(autoClassifyEnabled({ MIRABASE_AUTO_CLASSIFY: "off" })).toBe(false)
  expect(autoClassifyEnabled({ MIRABASE_AUTO_CLASSIFY: "0" })).toBe(false)
  expect(autoClassifyEnabled({ MIRABASE_AUTO_CLASSIFY: "on" })).toBe(true)
  expect(autoClassifyDelaySeconds({})).toBe(90)
  expect(autoClassifyDelaySeconds({ MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "0" })).toBe(0)
  expect(autoClassifyDelaySeconds({ MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "abc" })).toBe(90)
  expect(autoClassifyDelaySeconds({ MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "-5" })).toBe(90)
})

test("classifies automatically after publish and stores the tags with confidence in event_tags", async () => {
  engine = await createEngineWith({ MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "0" })
  const entryId = await write("一段值得分类的个人想法，够长到能切出块来", "auto-1")
  await processUntilIdle(engine!)

  expect(classifier.prompts.length).toBe(1)
  const tags = await engine!.db.query<{
    collection: string
    confidence: number | null
    content_role: string
    updated_at: string
  }>("SELECT collection, confidence, content_role, updated_at FROM event_tags WHERE entry_id = $1", [entryId])
  expect(tags.rows[0]).toMatchObject({ collection: "notes", content_role: "inspiration" })
  expect(tags.rows[0]?.confidence).toBeCloseTo(0.42, 5)
  expect(tags.rows[0]?.updated_at).not.toBeNull()
  expect((await classifyJobs(entryId)).map((row) => row.status)).toEqual(["done"])
})

test("a new version with unchanged text is skipped without calling the model", async () => {
  engine = await createEngineWith({ MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "0" })
  const entryId = await write("同一段正文，改的只是标题", "auto-2")
  await processUntilIdle(engine!)
  const receipt = await engine!.db.query<{ latest_version_id: string }>(
    "SELECT latest_version_id FROM entries WHERE id = $1",
    [entryId],
  )
  expect(classifier.prompts.length).toBe(1)

  await updateEntry(
    engine!,
    entryId,
    {
      operation: "replace",
      base_version_id: receipt.rows[0]!.latest_version_id,
      input: { kind: "content", content: "同一段正文，改的只是标题" },
      source: { source_type: "note", tier: "knowledge" },
    },
    KNOWLEDGE_APPEND_AUTHORIZATION,
  )
  await processUntilIdle(engine!)

  // Another classify job was queued for the new version, but it found the fingerprint unchanged and did not call the
  // model.
  expect(classifier.prompts.length).toBe(1)
  expect((await classifyJobs(entryId)).length).toBe(2)
})

test("consecutive publishes during editing merge into one pending job that points at the latest version", async () => {
  // The delay stays at the default 90 seconds: the job is queued but processUntilIdle cannot claim it, which makes the
  // merge observable.
  engine = await createEngineWith({})
  const entryId = await write("第一版正文，长度足够切块", "auto-3")
  await processUntilIdle(engine!)
  const afterFirst = await classifyJobs(entryId)
  expect(afterFirst.length).toBe(1)
  expect(classifier.prompts.length).toBe(0)

  const latest = await engine!.db.query<{ latest_version_id: string }>(
    "SELECT latest_version_id FROM entries WHERE id = $1",
    [entryId],
  )
  await updateEntry(
    engine!,
    entryId,
    {
      operation: "replace",
      base_version_id: latest.rows[0]!.latest_version_id,
      input: { kind: "content", content: "第二版正文，用户又敲了几个字进去" },
      source: { source_type: "note", tier: "knowledge" },
    },
    KNOWLEDGE_APPEND_AUTHORIZATION,
  )
  await processUntilIdle(engine!)

  const afterSecond = await classifyJobs(entryId)
  expect(afterSecond.length).toBe(1)
  const current = await engine!.db.query<{ current_version_id: string }>(
    "SELECT current_version_id FROM entries WHERE id = $1",
    [entryId],
  )
  expect(afterSecond[0]?.version_id).toBe(current.rows[0]?.current_version_id)
})

test("queues no classify job when the switch is off", async () => {
  engine = await createEngineWith({ MIRABASE_AUTO_CLASSIFY: "off" })
  const entryId = await write("关掉开关之后写的内容", "auto-4")
  await processUntilIdle(engine!)
  expect(await classifyJobs(entryId)).toEqual([])
  expect(classifier.prompts.length).toBe(0)
})

test("queues no classify job when no model is configured", async () => {
  root = mkdtempSync(join(tmpdir(), "mirabase-classify-off-"))
  engine = await createEngine(
    { l0Dir: join(root, "l0"), env: {} },
    {
      parsers: parsers(),
      embedder: createHashEmbedder(),
      reranker: createNoopReranker(),
      answerer: createNoopAnswerProvider(),
      // No classifier is injected: createEngine builds an unconfigured stub (configured=false) from the empty env.
      snapshotter: {
        fetchPageHtml: () => Promise.resolve("<html></html>"),
        downloadImage: () => Promise.resolve(undefined),
      },
    },
  )
  const entryId = await write("没有模型的部署里写的内容", "auto-5")
  await processUntilIdle(engine!)
  const jobs = await engine!.db.query<{ count: number }>(
    "SELECT count(*)::int AS count FROM jobs WHERE entry_id = $1 AND stage = 'classify'",
    [entryId],
  )
  expect(jobs.rows[0]?.count).toBe(0)
})

test("a model error leaves the version published and reschedules the classify job with backoff instead of marking it done", async () => {
  root = mkdtempSync(join(tmpdir(), "mirabase-classify-fail-"))
  classifier = { prompts: [], classifyEvents: () => Promise.reject(new Error("boom")) } as RecordingClassifier
  engine = await createEngine(
    { l0Dir: join(root, "l0"), env: { MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "0" } },
    {
      parsers: parsers(),
      embedder: createHashEmbedder(),
      reranker: createNoopReranker(),
      answerer: createNoopAnswerProvider(),
      classifier,
      snapshotter: {
        fetchPageHtml: () => Promise.resolve("<html></html>"),
        downloadImage: () => Promise.resolve(undefined),
      },
    },
  )
  const entryId = await write("模型会炸的那条内容，正文本身完全正常", "auto-6")
  await processUntilIdle(engine!)

  const version = await engine!.db.query<{ status: string }>(
    "SELECT v.status FROM versions v JOIN entries e ON e.current_version_id = v.id WHERE e.id = $1",
    [entryId],
  )
  expect(version.rows[0]?.status).toBe("published")
  expect((await classifyJobs(entryId)).map((row) => row.status)).toEqual(["queued"])
})
