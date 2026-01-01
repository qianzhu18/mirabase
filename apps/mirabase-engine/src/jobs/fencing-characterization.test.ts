import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { expect, test } from "vitest"

import { createHashEmbedder } from "../adapters/embedding.js"
import { createNoopAnswerProvider } from "../adapters/llm.js"
import type { ParserAdapters } from "@mirabase/document-parsing"
import { createNoopReranker } from "../adapters/rerank.js"
import { CreateEntryRequestSchema } from "../contract.js"
import { createEngine } from "../engine.js"
import { createEntry } from "../entries/entries.js"
import { processOneJob } from "../ingest.js"
import { KNOWLEDGE_APPEND_AUTHORIZATION } from "../authority/tier-policy.js"

function gatedParsers(
  started: PromiseWithResolvers<void>,
  release: PromiseWithResolvers<void>,
): ParserAdapters {
  return {
    async parseText(text) {
      started.resolve()
      await release.promise
      return { content: text, format: "text" }
    },
    parseUrl: (url) => Promise.resolve({ content: url, format: "text" }),
    parseImage: () => Promise.resolve({ content: "image", format: "text" }),
    parsePdf: () => Promise.resolve({ content: "pdf", format: "text" }),
    parseAudio: () => Promise.resolve({ content: "audio", format: "text" }),
    parseRecord: (fields) => Promise.resolve({ content: JSON.stringify(fields), format: "text" }),
    parseEvent: (name) => Promise.resolve({ content: name, format: "text" }),
  }
}

test("marks one queued job running and excludes it from a second claim", async () => {
  // Given: one queued parse job whose parser is held open after claim.
  const l0Dir = mkdtempSync(join(tmpdir(), "mirabase-job-characterization-"))
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const engine = await createEngine(
    { l0Dir, env: {} },
    {
      parsers: gatedParsers(started, release),
      embedder: createHashEmbedder(),
      reranker: createNoopReranker(),
      answerer: createNoopAnswerProvider(),
    },
  )

  try {
    await createEntry(
      engine,
      CreateEntryRequestSchema.parse({
        input: { kind: "content", content: "baseline claim" },
        source: { source_type: "note" },
      }),
      KNOWLEDGE_APPEND_AUTHORIZATION,
    )

    // When: one worker claims the job and a second worker tries concurrently.
    const firstClaim = processOneJob(engine)
    await started.promise
    const running = await engine.db.query<{ readonly status: string }>(
      "SELECT status FROM jobs WHERE stage = 'parse'",
    )
    const secondClaim = await processOneJob(engine)
    release.resolve()
    const firstProcessed = await firstClaim

    // Then: running is observable, the duplicate claim is rejected, and completion is done.
    expect(running.rows).toEqual([{ status: "running" }])
    expect(secondClaim).toBe(false)
    expect(firstProcessed).toBe(true)
    const completed = await engine.db.query<{ readonly status: string }>(
      "SELECT status FROM jobs WHERE stage = 'parse'",
    )
    expect(completed.rows).toEqual([{ status: "done" }])
  } finally {
    release.resolve()
    await engine.db.close()
    rmSync(l0Dir, { recursive: true, force: true })
  }
})
