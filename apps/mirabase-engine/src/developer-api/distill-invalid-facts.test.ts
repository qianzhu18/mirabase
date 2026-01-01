import { afterEach, beforeEach, expect, test } from "vitest"

import type { ExtractionResult, FactExtractor } from "../adapters/llm.js"
import { processUntilIdle } from "../ingest.js"
import { promptEvent, scriptedClassifier, textParsers } from "../ingest/distill-test-support.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV, type Json } from "./file-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"

// When every fact in a model reply failed validation, the distillation counted as a success with zero facts
// and replaced the ledger, so one malformed reply erased every memory of the file. It is now a failure (retried with
// backoff; the old memories stay); an explicit empty `memoryFacts` array still means "no memories".

const ENV = { ...FILE_ENV, MIRABASE_AUTO_SUMMARIZE: "off", MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "0", MIRABASE_AUTO_DISTILL_DELAY_SECONDS: "0" }

let fixture: ApiKeyFixture
let app: ApiKeyFixture["app"]
let admin: SeededApiKey
let mode: "ok" | "invalid" | "empty"

const distiller: FactExtractor = {
  configured: true,
  extractFacts: (prompt: string): Promise<ExtractionResult> => {
    const event = promptEvent(prompt)
    const sentence = event.text.split(/[。\n]/u).map((part) => part.trim()).find((part) => part.includes("代号")) ?? event.text
    const facts = mode === "empty" ? [] : mode === "invalid"
      // Structurally an array, but no element is a fact (no statement, no sources).
      ? [{ id: "broken", kind: 42 }, { note: "not a fact" }]
      : [{ id: `fact_${sentence}`, kind: "decision", statement: sentence, sources: [{ rawEventId: event.id, quote: sentence }] }]
    return Promise.resolve({ kind: "generated", json: JSON.stringify({ memoryFacts: facts, episodeRelations: [] }) })
  },
}

beforeEach(async () => {
  mode = "ok"
  fixture = await createApiKeyFixture({
    engineEnv: ENV, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
    parsers: textParsers(), classifier: scriptedClassifier(), engineOverrides: { distiller },
  })
  admin = await fixture.seedKey({ principalId: "principal-alice" })
  app = fixture.appWithEnv(ENV)
})

afterEach(async () => {
  await fixture.close()
})

async function put(text: string): Promise<string> {
  const written = await Promise.resolve(app.request(`/v2/spaces/${TREE_SPACE}/files?path=${encodeURIComponent("/notes/a.md")}`, {
    method: "PUT", headers: keyHeaders(admin.token, { "content-type": "text/plain" }), body: text,
  }))
  expect(written.status, await written.clone().text()).toBeLessThan(300)
  await processUntilIdle(fixture.engine)
  return (((await written.json()) as Json)["entry"] as Json)["id"] as string
}

async function live(entryId: string): Promise<readonly string[]> {
  return (await fixture.admin.query<{ statement: string }>(
    "SELECT statement FROM facts WHERE strpos(id, $1) = 1 AND status = 'active' ORDER BY statement", [`distill:${entryId}:`],
  )).rows.map((row) => row.statement)
}

test("a reply whose facts are all invalid fails the distillation and keeps the memories it had", async () => {
  const entryId = await put("项目代号定为蓝鲸。\n")
  expect(await live(entryId)).toEqual(["项目代号定为蓝鲸"])
  mode = "invalid"
  // Same text, new version: the distillation runs again (unchanged text would be settled without the model), so edit.
  await put("项目代号定为蓝鲸。\n补一句。\n")
  // Drain the retries that back off.
  await fixture.admin.query("UPDATE jobs SET run_after = now() WHERE stage = 'distill' AND status = 'queued'")
  await processUntilIdle(fixture.engine)
  expect(await live(entryId)).toEqual(["项目代号定为蓝鲸"])
  const jobs = await fixture.admin.query<{ status: string; error: string | null }>(
    "SELECT status, error FROM jobs WHERE entry_id = $1 AND stage = 'distill' ORDER BY created_at DESC LIMIT 1", [entryId],
  )
  expect(jobs.rows[0]?.error ?? "").toContain("no valid fact")
})

test("an explicit empty memoryFacts array still means no memories", async () => {
  const entryId = await put("项目代号定为蓝鲸。\n")
  mode = "empty"
  await put("项目代号定为蓝鲸。\n补一句。\n")
  expect(await live(entryId)).toEqual([])
})
