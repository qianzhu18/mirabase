import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, test } from "vitest"

import { createHashEmbedder } from "../adapters/embedding.js"
import type { EventClassifier } from "../adapters/llm.js"
import { CLASSIFIER_PROMPT_VERSION } from "../adapters/llm.js"
import { classifierTagNames, CLASSIFIER_TAG_NAME_LIMIT, createTag } from "../organization/organization.js"
import { runConsolidation } from "../consolidation/consolidate.js"
import { KNOWLEDGE_APPEND_AUTHORIZATION } from "../authority/tier-policy.js"
import { createEngine, withEngineTenant, type Engine } from "../engine.js"
import { createEntry } from "../entries/entries.js"
import { processUntilIdle } from "../ingest.js"
import { hashParts } from "../processing/lineage-hash.js"
import { scheduleClassificationAfterPublish } from "./stage-classify.js"

let engine: Engine | undefined
let root: string | undefined
const prompts: string[] = []

afterEach(async () => {
  await engine?.db.close()
  if (root !== undefined) rmSync(root, { recursive: true, force: true })
  engine = undefined
  root = undefined
  prompts.length = 0
})

const classifier: EventClassifier = {
  classifyEvents: (prompt) => {
    prompts.push(prompt)
    const ids = [...prompt.matchAll(/"id":"([^"]+)"/g)].flatMap((match) => match[1] === undefined ? [] : [match[1]])
    return Promise.resolve({
      kind: "generated",
      json: JSON.stringify({ tags: ids.map((rawEventId) => ({
        rawEventId, collection: "notes", topics: [], confidence: 0.3,
      })) }),
    })
  },
}

async function fixture(auto: boolean): Promise<Engine> {
  root = mkdtempSync(join(tmpdir(), "mirabase-classifier-vocabulary-"))
  engine = await createEngine(
    { l0Dir: root, env: { MIRABASE_AUTO_CLASSIFY: auto ? "on" : "off", MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "0" } },
    { embedder: createHashEmbedder(), classifier },
  )
  await engine.db.query(
    "INSERT INTO collections (id, tenant, name) VALUES ('work-space', $1, 'Work')", [engine.tenant],
  )
  await createTag(engine, "MCP")
  await createTag(engine, "投融资", "work-space")
  await createTag(withEngineTenant(engine, "another-tenant"), "其他租户的私有标签")
  return engine
}

async function entry(scoped: Engine, collectionId?: string): Promise<{ readonly id: string; readonly versionId: string }> {
  const result = await createEntry(scoped, {
    input: { kind: "content", content: "一段关于如何组织长期知识资料的记录，足够分类并建立索引。" },
    source: { source_type: "note", ...(collectionId === undefined ? {} : { collection_id: collectionId }) },
    options: { dedupe: false },
  }, KNOWLEDGE_APPEND_AUTHORIZATION)
  return { id: result.entry_id, versionId: result.version_id }
}

function expectScopedPrompts(defaultId: string, workId: string): void {
  expect(prompts).toHaveLength(2)
  const personal = prompts.find((prompt) => prompt.includes(defaultId))
  const work = prompts.find((prompt) => prompt.includes(workId))
  expect(personal).toContain('"MCP"')
  expect(personal).not.toContain("投融资")
  expect(work).toContain("投融资")
  expect(work).not.toContain('"MCP"')
  for (const prompt of prompts) expect(prompt).not.toContain("其他租户的私有标签")
}

test("auto-classification receives only existing tags of the current tenant and Space, and keeps empty topics and low confidence as is", async () => {
  const scoped = await fixture(true)
  const personal = await entry(scoped)
  const work = await entry(scoped, "work-space")
  const manual = await createTag(scoped, "用户手动确认")
  await scoped.db.query("INSERT INTO entry_user_tags (tenant, entry_id, tag_id) VALUES ($1, $2, $3)", [scoped.tenant, personal.id, manual.id])
  await processUntilIdle(scoped)

  expectScopedPrompts(personal.id, work.id)
  const tags = await scoped.db.query<{ topics: string[]; confidence: number }>("SELECT topics, confidence FROM event_tags ORDER BY entry_id")
  expect(tags.rows).toHaveLength(2)
  expect(tags.rows.every((tag) => tag.topics.length === 0 && Math.abs(tag.confidence - 0.3) < 0.001)).toBe(true)
  expect((await scoped.db.query("SELECT tag_id FROM entry_user_tags WHERE entry_id = $1", [personal.id])).rows).toEqual([{ tag_id: manual.id }])
})

test("consolidation classification passes the same existing-tag vocabulary per partition", async () => {
  const scoped = await fixture(false)
  const personal = await entry(scoped)
  const work = await entry(scoped, "work-space")
  await processUntilIdle(scoped)
  expect(prompts).toHaveLength(0)
  await runConsolidation(scoped, {
    classifier,
    extractor: { extractFacts: () => Promise.resolve({ kind: "generated", json: '{"memoryFacts":[]}' }) },
  })
  expectScopedPrompts(personal.id, work.id)
})

test("a classification marker and text fingerprint from an old prompt version do not block the new prompt from running", async () => {
  const scoped = await fixture(false)
  const saved = await entry(scoped)
  await processUntilIdle(scoped)
  const content = (await scoped.db.query<{ content: string }>("SELECT content FROM documents WHERE version_id = $1", [saved.versionId])).rows[0]?.content ?? ""
  const priorPrefix = `classified:v${CLASSIFIER_PROMPT_VERSION - 1}:`
  await scoped.db.query("INSERT INTO meta (key, value) VALUES ($1, $2), ($3, $4)", [
    `${priorPrefix}${saved.id}`, saved.versionId,
    `${priorPrefix}fp:${saved.id}`, hashParts(["auto-classify-v1", priorPrefix, content]),
  ])
  const enabled = { ...scoped, env: { ...scoped.env, MIRABASE_AUTO_CLASSIFY: "on" } }
  await scheduleClassificationAfterPublish(enabled.db, enabled, { tenant: enabled.tenant, entryId: saved.id, versionId: saved.versionId })
  await processUntilIdle(enabled)
  expect(prompts).toHaveLength(1)
  expect(prompts[0]).toContain('"MCP"')
})

test("the vocabulary has stable count and length bounds, an unknown Space does not fall back to the whole tenant, and manual tags are kept as is", async () => {
  const scoped = await fixture(false)
  const tooLong = "长".repeat(33)
  const exactLimit = "界".repeat(32)
  await createTag(scoped, tooLong)
  await createTag(scoped, exactLimit)
  expect(await classifierTagNames(scoped, undefined)).toEqual(["MCP", exactLimit])
  expect(await classifierTagNames(scoped, "work-space")).toEqual(["投融资"])
  expect(await classifierTagNames(scoped, "unknown-space")).toEqual([])
  expect(await classifierTagNames(withEngineTenant(scoped, "another-tenant"), undefined)).toEqual(["其他租户的私有标签"])
  const spaceId = (await scoped.db.query<{ collection_id: string }>("SELECT collection_id FROM user_tags WHERE name = 'MCP'")).rows[0]?.collection_id
  await scoped.db.query(
    `INSERT INTO user_tags (id, tenant, collection_id, name, created_at)
     SELECT 'bounded-' || number, $1, $2, '主题' || number,
       (SELECT max(created_at) + interval '1 second' FROM user_tags WHERE tenant = $1 AND collection_id = $2)
       FROM generate_series(1, $3::integer) AS number`,
    [scoped.tenant, spaceId, CLASSIFIER_TAG_NAME_LIMIT + 5],
  )
  const before = (await scoped.db.query("SELECT id, name FROM user_tags ORDER BY id")).rows
  const first = await classifierTagNames(scoped, undefined)
  expect(first).toHaveLength(CLASSIFIER_TAG_NAME_LIMIT)
  expect(await classifierTagNames(scoped, undefined)).toEqual(first)
  expect(first.slice(0, 2)).toEqual(["MCP", exactLimit])
  expect((await scoped.db.query("SELECT id, name FROM user_tags ORDER BY id")).rows).toEqual(before)
  expect(before).toContainEqual(expect.objectContaining({ name: tooLong }))
})
