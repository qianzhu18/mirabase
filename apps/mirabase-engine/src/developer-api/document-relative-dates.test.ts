import { afterEach, beforeEach, expect, test } from "vitest"

import type { ExtractionResult, FactExtractor } from "../adapters/llm.js"
import { DOCUMENT_DATE_ANCHORS } from "../prompts/fact-extraction.js"
import { processUntilIdle } from "../ingest.js"
import { promptEvent, scriptedClassifier, textParsers } from "../ingest/distill-test-support.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV, type Json } from "./file-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"

// A fictional story with no date in it (“昨天晚上我家被偷窃”) was distilled into
// “孙家于夜间被窃”: the model counted “昨天” from capturedAt, which for a document without `occurred_at` is the
// upload time. The fake model below does exactly that, so this checks the deterministic backstop; the prompt now tells
// the model the same rule.

const ENV = { ...FILE_ENV, MIRABASE_AUTO_SUMMARIZE: "off", MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "0", MIRABASE_AUTO_DISTILL_DELAY_SECONDS: "0" }
const STORY = "孙格恩说：“昨天晚上我家被偷窃，窃贼在墙上留下了‘江南燕’三个字。”\n看门的老荣已经被警察带走。\n"
const DATED_STORY = "孙格恩说：“昨天晚上我家被偷窃。”\n"

let fixture: ApiKeyFixture
let app: ApiKeyFixture["app"]
let admin: SeededApiKey
let prompts: string[]

function capturedAtOf(prompt: string): Date {
  const line = prompt.split("\n").find((candidate) => candidate.startsWith("{\"id\"")) ?? "{}"
  return new Date((JSON.parse(line) as { capturedAt: string }).capturedAt)
}

/** A model that resolves “昨天” from capturedAt, as the real one did on production. */
const distiller: FactExtractor = {
  configured: true,
  extractFacts: (prompt: string): Promise<ExtractionResult> => {
    prompts.push(prompt)
    const event = promptEvent(prompt)
    const day = new Date(capturedAtOf(prompt).getTime() - 86_400_000)
    const iso = day.toISOString().slice(0, 10)
    const facts = [
      {
        id: "theft", kind: "summary", statement: `孙家于${iso}夜间被窃，窃贼在墙上留下“江南燕”三字。`, validFrom: `${iso}T14:00:00Z`,
        sources: [{ rawEventId: event.id, quote: "昨天晚上我家被偷窃" }],
      },
      {
        // A date with nothing relative in its quote: kept as the model wrote it, never dropped.
        id: "arrest", kind: "summary", statement: `看门的老荣于${iso}被警察带走。`,
        sources: [{ rawEventId: event.id, quote: "看门的老荣已经被警察带走" }],
      },
      { id: "name", kind: "summary", statement: "窃贼在墙上留下“江南燕”三字。", sources: [{ rawEventId: event.id, quote: "窃贼在墙上留下了‘江南燕’三个字" }] },
    ].filter((fact) => event.text.includes(fact.sources[0]?.quote ?? "\u0000"))
    return Promise.resolve({ kind: "generated", json: JSON.stringify({ memoryFacts: facts, episodeRelations: [] }) })
  },
}

beforeEach(async () => {
  prompts = []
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

async function put(path: string, text: string, query = ""): Promise<string> {
  const written = await Promise.resolve(app.request(`/v2/spaces/${TREE_SPACE}/files?path=${encodeURIComponent(path)}${query}`, {
    method: "PUT", headers: keyHeaders(admin.token, { "content-type": "text/plain" }), body: text,
  }))
  expect(written.status, await written.clone().text()).toBeLessThan(300)
  await processUntilIdle(fixture.engine)
  return (((await written.json()) as Json)["entry"] as Json)["id"] as string
}

async function live(entryId: string): Promise<readonly { statement: string; valid_from: Date | null }[]> {
  return (await fixture.admin.query<{ statement: string; valid_from: Date | null }>(
    "SELECT statement, valid_from FROM facts WHERE strpos(id, $1) = 1 AND status = 'active' ORDER BY statement", [`distill:${entryId}:`],
  )).rows
}

test("an undated story: a date computed from the upload time goes back to the story's own wording", async () => {
  const entryId = await put("/stories/04.txt", STORY)
  const facts = await live(entryId)
  const theft = facts.find((fact) => fact.statement.startsWith("孙家"))
  expect(theft?.statement).toBe("孙家于昨天夜间被窃，窃贼在墙上留下“江南燕”三字。")
  // The computed validFrom is gone too.
  expect(theft?.valid_from).toBeNull()
  // Every fact is kept: the one whose quote has no relative word stays as the model wrote it.
  expect(facts).toHaveLength(3)
  expect(facts.some((fact) => /^看门的老荣于\d{4}-\d{2}-\d{2}被警察带走。$/u.test(fact.statement))).toBe(true)
  // The prompt says capturedAt is only the storage time.
  expect(prompts.at(-1)).toContain(DOCUMENT_DATE_ANCHORS.stored)
  expect(prompts.at(-1)).not.toContain(DOCUMENT_DATE_ANCHORS.dated)
})

test("a document the writer dated (occurred_at): relative times may be resolved against that date", async () => {
  const entryId = await put("/stories/dated.txt", DATED_STORY, `&occurred_at=${encodeURIComponent("2026-03-05T12:00:00Z")}`)
  const facts = await live(entryId)
  expect(facts.map((fact) => fact.statement)).toEqual(["孙家于2026-03-04夜间被窃，窃贼在墙上留下“江南燕”三字。"])
  expect(prompts.at(-1)).toContain(DOCUMENT_DATE_ANCHORS.dated)
})

test("a document that states a date of its own is left alone", async () => {
  const entryId = await put("/stories/diary.txt", `2026年3月5日\n${STORY}`)
  const facts = await live(entryId)
  expect(facts).toHaveLength(3)
  expect(facts.some((fact) => /\d{4}-\d{2}-\d{2}/u.test(fact.statement))).toBe(true)
})
