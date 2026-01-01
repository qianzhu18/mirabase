import { afterEach, beforeEach, expect, test } from "vitest"

import type { ExtractionResult, FactExtractor } from "../adapters/llm.js"
import { processUntilIdle } from "../ingest.js"
import { promptEvent, scriptedClassifier, textParsers } from "../ingest/distill-test-support.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV, type Json } from "./file-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"

// Distilling an ordinary file read only the first 2,000 characters of it (`eventText` in
// `consolidation/content-attribution.ts`), and the fingerprint was built from the same truncated text. A memory stated
// past that point was never extracted, and editing it never distilled the file again. On the developer API a longer
// file is now distilled in windows over its whole text (`entry-distill-windows.ts`), still behind the attribution gate.

const ENV = {
  ...FILE_ENV,
  MIRABASE_AUTO_SUMMARIZE: "off",
  MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "0",
  MIRABASE_AUTO_DISTILL_DELAY_SECONDS: "0",
}
const FILLER = "这是一段用来占位的流水账，记录了很多无关紧要的日常细节。\n".repeat(110)
const LATE = (codename: string) => `${FILLER}项目代号定为${codename}。\n`

let fixture: ApiKeyFixture
let app: ApiKeyFixture["app"]
let admin: SeededApiKey
let prompts: string[]

/** One fact for each sentence that names a code name; nothing else. */
const distiller: FactExtractor = {
  configured: true,
  extractFacts: (prompt: string): Promise<ExtractionResult> => {
    prompts.push(prompt)
    const event = promptEvent(prompt)
    const named = event.text.split(/[。\n]/u).map((part) => part.trim()).filter((part) => part.includes("项目代号"))
    return Promise.resolve({
      kind: "generated",
      json: JSON.stringify({
        memoryFacts: named.map((sentence) => ({
          id: `fact_${sentence}`, kind: "decision", statement: sentence, sources: [{ rawEventId: event.id, quote: sentence }],
        })),
        episodeRelations: [],
      }),
    })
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

async function put(text: string): Promise<string> {
  const written = await Promise.resolve(app.request(`/v2/spaces/${TREE_SPACE}/files?path=${encodeURIComponent("/notes/long.md")}`, {
    method: "PUT", headers: keyHeaders(admin.token, { "content-type": "text/plain" }), body: text,
  }))
  expect(written.status, await written.clone().text()).toBeLessThan(300)
  await processUntilIdle(fixture.engine)
  return (((await written.json()) as Json)["entry"] as Json)["id"] as string
}

async function statements(entryId: string): Promise<readonly string[]> {
  return (await fixture.admin.query<{ statement: string }>(
    "SELECT statement FROM facts WHERE strpos(id, $1) = 1 AND status <> 'deleted' ORDER BY statement", [`distill:${entryId}:`],
  )).rows.map((row) => row.statement)
}

test("a memory stated past the first 2,000 characters is extracted, and editing it there distills the file again", async () => {
  expect(LATE("蓝鲸").indexOf("项目代号")).toBeGreaterThan(3000)
  const entryId = await put(LATE("蓝鲸"))
  expect(prompts.some((prompt) => prompt.includes("项目代号定为蓝鲸"))).toBe(true)
  expect(await statements(entryId)).toEqual(["项目代号定为蓝鲸"])

  await put(LATE("白鹭"))
  expect(prompts.some((prompt) => prompt.includes("项目代号定为白鹭"))).toBe(true)
  expect(await statements(entryId)).toEqual(["项目代号定为白鹭"])
})

test("a short file keeps the single prompt it had", async () => {
  await put("项目代号定为海燕。\n")
  expect(prompts).toHaveLength(1)
  expect(prompts[0]).toContain("项目代号定为海燕")
})
