import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, expect, test } from "vitest"

import { createHashEmbedder } from "../adapters/embedding.js"
import { createNoopAnswerProvider } from "../adapters/llm.js"
import type { ParserAdapters } from "@mirabase/document-parsing"
import { createNoopReranker } from "../adapters/rerank.js"
import type { Engine } from "../engine.js"
import { createEngine } from "../engine.js"
import { createEntryWithRelation } from "../entries/entry-create.js"
import { KNOWLEDGE_APPEND_AUTHORIZATION } from "../authority/tier-policy.js"

// Enqueueing is atomic with the version write. A crash between commit and enqueue would leave a version in `accepted`
// with no job, which neither reclaim nor retry can recover.

function stubParsers(): ParserAdapters {
  return {
    parseText: (text) => Promise.resolve({ content: text, format: "text" }),
    parseUrl: (url) => Promise.resolve({ content: url, format: "markdown" }),
    parseImage: () => Promise.resolve({ content: "图片", format: "text" }),
    parsePdf: () => Promise.resolve({ content: "PDF", format: "text" }),
    parseAudio: () => Promise.reject(new Error("audio unavailable")),
    parseRecord: () => Promise.resolve({ content: "record", format: "text" }),
    parseEvent: (name) => Promise.resolve({ title: name, content: name, format: "text" }),
  }
}

let l0Dir: string
let engine: Engine

beforeEach(async () => {
  l0Dir = mkdtempSync(join(tmpdir(), "mirabase-test-enqueue-"))
  engine = await createEngine(
    { l0Dir, env: {} },
    {
      parsers: stubParsers(),
      embedder: createHashEmbedder(),
      reranker: createNoopReranker(),
      answerer: createNoopAnswerProvider(),
      snapshotter: {
        fetchPageHtml: () => Promise.resolve("<html><body>桩</body></html>"),
        downloadImage: () => Promise.resolve(undefined),
      },
    },
  )
})

afterEach(async () => {
  await engine.db.close()
  rmSync(l0Dir, { recursive: true, force: true })
})

test("the parse job exists inside the transaction that writes the version", async () => {
  // `relation.link` runs inside the transaction after the enqueue; seeing the job there proves the enqueue happens
  // before commit.
  let jobsVisibleInsideTransaction: number | undefined

  await createEntryWithRelation(engine, {
    request: {
      input: { kind: "content", content: "验证入队原子性的笔记" },
      source: { source_type: "note" },
    },
    authorization: KNOWLEDGE_APPEND_AUTHORIZATION,
    relation: {
      authorize: () => Promise.resolve(),
      link: async (tx, target) => {
        const jobs = await tx.query<{ readonly count: number }>(
          "SELECT count(*)::int AS count FROM jobs WHERE entry_id = $1 AND stage = 'parse'",
          [target.entryId],
        )
        jobsVisibleInsideTransaction = jobs.rows[0]?.count
      },
    },
  })

  expect(jobsVisibleInsideTransaction).toBe(1)
})

test("a rollback removes the version and its job together", async () => {
  await expect(
    createEntryWithRelation(engine, {
      request: {
        input: { kind: "content", content: "会回滚的笔记" },
        source: { source_type: "note" },
      },
      authorization: KNOWLEDGE_APPEND_AUTHORIZATION,
      relation: {
        authorize: () => Promise.resolve(),
        link: () => Promise.reject(new Error("relation boom")),
      },
    }),
  ).rejects.toThrow("relation boom")

  const jobs = await engine.db.query<{ readonly count: number }>("SELECT count(*)::int AS count FROM jobs")
  const versions = await engine.db.query<{ readonly count: number }>("SELECT count(*)::int AS count FROM versions")
  expect(jobs.rows[0]?.count).toBe(0)
  expect(versions.rows[0]?.count).toBe(0)
})
