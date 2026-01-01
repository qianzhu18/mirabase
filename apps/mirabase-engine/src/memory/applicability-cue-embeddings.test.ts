import { afterEach, beforeEach, expect, test } from "vitest"

import { KNOWLEDGE_APPEND_AUTHORIZATION } from "../authority/tier-policy.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "../developer-api/api-key-test-support.js"
import { FILE_ENV } from "../developer-api/file-test-support.js"
import { TREE_SPACE } from "../developer-api/tree-test-support.js"
import { withEngineTenant } from "../engine.js"
import { updateEntry } from "../entries/entries.js"
import { processUntilIdle } from "../ingest.js"
import { reembedStaleEmbeddings } from "../ingest/reembed.js"
import { EMBED_DIM } from "../migrations/schema-names.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { readVersionCues, sweepDeletedEntryCueEmbeddings } from "./applicability-cue-embeddings.js"

// 记忆“什么时候用得上”的线索向量（核心迁移 2 的 `memory_cue_embeddings`）跟着条目走：索引写、删除删、更正带过去、
// 不提线索的普通编辑沿用上一版、换模型重嵌、旧引擎留下的被清扫。走真路由、真库、真 worker。

type Memory = { readonly id: string; readonly entry_id?: string }
type CueRow = { readonly entry_id: string; readonly version_id: string; readonly ordinal: number; readonly cue: string; readonly model: string; readonly dims: number }

let fixture: ApiKeyFixture
let admin: SeededApiKey

beforeEach(async () => {
  fixture = await createApiKeyFixture({ engineEnv: FILE_ENV, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex() })
  admin = await fixture.seedKey({ principalId: "principal-alice" })
})

afterEach(async () => {
  await fixture.close()
})

async function send(method: string, path: string, body?: unknown): Promise<Response> {
  return fixture.appWithEnv(FILE_ENV).request(path, {
    method, headers: keyHeaders(admin.token), ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
}

async function remember(body: Readonly<Record<string, unknown>>): Promise<Memory> {
  const response = await send("POST", "/v2/memories", body)
  expect(response.status, await response.clone().text()).toBe(201)
  return await response.json() as Memory
}

async function correct(id: string, text: string): Promise<Memory> {
  const response = await send("POST", `/v2/memories/${encodeURIComponent(id)}/correct`, { text })
  expect(response.status, await response.clone().text()).toBe(200)
  return await response.json() as Memory
}

/** The entry a memory is stored in: the memory itself for a Space memory, the evidence entry for an account memory. */
const entryOf = (memory: Memory): string => memory.entry_id ?? memory.id

async function cueRows(entryId: string): Promise<readonly CueRow[]> {
  const result = await fixture.admin.query<CueRow>(
    `SELECT entry_id, version_id, ordinal, cue, model, array_length(vec_f32, 1) AS dims
       FROM memory_cue_embeddings WHERE entry_id = $1 ORDER BY version_id, ordinal`,
    [entryId],
  )
  return result.rows
}

const cuesOf = (rows: readonly CueRow[]): readonly string[] => rows.map((row) => row.cue)

test("indexing writes one row per cue, normalized and in order, embedded as a query with the entry's model; no cues, no rows", async () => {
  const release = await remember({
    scope: "project", space_id: TREE_SPACE, kind: "decision", text: "Ship on Wednesday",
    applies_when: ["  plan the   release ", "Plan the release", "写发布说明"],
  })
  const standup = await remember({ scope: "project", space_id: TREE_SPACE, kind: "decision", text: "Standup at 9:30" })
  await processUntilIdle(fixture.engine)

  const rows = await cueRows(entryOf(release))
  expect(rows.map((row) => [row.ordinal, row.cue, row.model, row.dims])).toEqual([
    [0, "plan the release", fixture.engine.embedder.model, EMBED_DIM],
    [1, "写发布说明", fixture.engine.embedder.model, EMBED_DIM],
  ])
  const current = await fixture.admin.query<{ current_version_id: string }>("SELECT current_version_id FROM entries WHERE id = $1", [entryOf(release)])
  expect(new Set(rows.map((row) => row.version_id))).toEqual(new Set([current.rows[0]?.current_version_id]))
  const [expected] = await fixture.engine.embedder.embed(["plan the release"], "query")
  const stored = await fixture.admin.query<{ vec: number[] }>("SELECT vec_f32 AS vec FROM memory_cue_embeddings WHERE entry_id = $1 AND ordinal = 0", [entryOf(release)])
  expect(stored.rows[0]?.vec.map((value) => Math.round(value * 1e5))).toEqual(expected?.map((value) => Math.round(value * 1e5)))

  expect(await cueRows(entryOf(standup))).toEqual([])
})

test("an account memory keeps its cues with its evidence entry, and a correction of either kind keeps the cues of what it replaces", async () => {
  const allergy = await remember({ scope: "account", kind: "fact", text: "Allergic to peanuts", applies_when: ["book a restaurant", "order food delivery"] })
  const release = await remember({ scope: "project", space_id: TREE_SPACE, kind: "decision", text: "Ship on Wednesday", applies_when: ["plan the release"] })
  await processUntilIdle(fixture.engine)
  expect(allergy.entry_id).toBeDefined()
  expect(cuesOf(await cueRows(entryOf(allergy)))).toEqual(["book a restaurant", "order food delivery"])

  const allergyFixed = await correct(allergy.id, "Allergic to peanuts and cashews")
  const releaseFixed = await correct(release.id, "Ship on Thursday")
  await processUntilIdle(fixture.engine)
  expect(entryOf(allergyFixed)).not.toBe(entryOf(allergy))
  expect(entryOf(releaseFixed)).not.toBe(entryOf(release))
  expect(cuesOf(await cueRows(entryOf(allergyFixed)))).toEqual(["book a restaurant", "order food delivery"])
  expect(cuesOf(await cueRows(entryOf(releaseFixed)))).toEqual(["plan the release"])
})

/** A new version through the generic entry edit, which knows nothing of cues (`updateEntry`). */
async function editGenerically(entryId: string, content: string): Promise<string> {
  const engine = withEngineTenant(fixture.engine, "tenant-acme")
  const current = await fixture.admin.query<{ latest_version_id: string; source_type: string; tier: "knowledge" | "memory" }>(
    "SELECT latest_version_id, source_type, tier FROM entries WHERE id = $1", [entryId],
  )
  const row = current.rows[0]
  if (row === undefined) throw new Error("entry fixture is missing")
  const receipt = await updateEntry(engine, entryId, {
    operation: "replace", base_version_id: row.latest_version_id, input: { kind: "content", content },
    source: { source_type: row.source_type, tier: row.tier },
  }, KNOWLEDGE_APPEND_AUTHORIZATION)
  if (receipt === undefined) throw new Error("edit returned no receipt")
  return receipt.version_id
}

test("an edit that does not mention cues keeps those of the version it edits, through several edits and a re-index", async () => {
  const release = await remember({ scope: "project", space_id: TREE_SPACE, kind: "decision", text: "Ship on Wednesday", applies_when: ["plan the release"] })
  await processUntilIdle(fixture.engine)
  const entryId = entryOf(release)
  await editGenerically(entryId, "Ship on Wednesday, after the freeze")
  await processUntilIdle(fixture.engine)
  const second = await editGenerically(entryId, "Ship on Wednesday, after the freeze, before noon")
  await processUntilIdle(fixture.engine)
  expect((await cueRows(entryId)).map((row) => [row.version_id, row.cue])).toEqual([[second, "plan the release"]])
  // Read from the versions' writes, not from the rows: a re-index after the rows are gone finds them again.
  await fixture.admin.query("DELETE FROM memory_cue_embeddings WHERE entry_id = $1", [entryId])
  expect(await readVersionCues(fixture.admin, second)).toEqual(["plan the release"])
})

async function docEmbeddings(entryId: string): Promise<number> {
  const result = await fixture.admin.query<{ n: number }>("SELECT count(*)::int AS n FROM doc_embeddings WHERE entry_id = $1", [entryId])
  return result.rows[0]?.n ?? 0
}

async function forget(memory: Memory, mode?: "erase"): Promise<void> {
  const response = await send("DELETE", `/v2/memories/${encodeURIComponent(memory.id)}${mode === undefined ? "" : `?mode=${mode}`}`)
  expect(response.status, await response.clone().text()).toBe(200)
}

test("a forgotten Space memory keeps its cue rows with its other index rows, so a restore is whole; erasing removes them, as does forgetting an account memory", async () => {
  const release = await remember({ scope: "project", space_id: TREE_SPACE, kind: "decision", text: "Ship on Wednesday", applies_when: ["plan the release"] })
  const allergy = await remember({ scope: "account", kind: "fact", text: "Allergic to peanuts", applies_when: ["book a restaurant"] })
  await processUntilIdle(fixture.engine)
  expect(await cueRows(entryOf(release))).toHaveLength(1)
  expect(await cueRows(entryOf(allergy))).toHaveLength(1)

  await forget(release)
  await forget(allergy)
  await processUntilIdle(fixture.engine)
  expect(await docEmbeddings(entryOf(release))).toBeGreaterThan(0)
  expect(cuesOf(await cueRows(entryOf(release)))).toEqual(["plan the release"])
  // An account memory has no reversible state: it is erased with its evidence entry.
  expect(await cueRows(entryOf(allergy))).toEqual([])

  await forget(release, "erase")
  await processUntilIdle(fixture.engine)
  expect(await cueRows(entryOf(release))).toEqual([])
})

test("re-embedding rewrites rows of another model from their stored text; the sweep drops rows only of entries already cleaned up", async () => {
  const release = await remember({ scope: "project", space_id: TREE_SPACE, kind: "decision", text: "Ship on Wednesday", applies_when: ["plan the release", "写发布说明"] })
  const standup = await remember({ scope: "project", space_id: TREE_SPACE, kind: "decision", text: "Standup at 9:30", applies_when: ["plan my day"] })
  const kept = await remember({ scope: "project", space_id: TREE_SPACE, kind: "decision", text: "Retro every other Friday", applies_when: ["plan the sprint"] })
  await processUntilIdle(fixture.engine)

  // As an engine with another model left them.
  await fixture.admin.query("UPDATE memory_cue_embeddings SET model = 'old-model', vec_f32 = array_fill(0::real, ARRAY[8]) WHERE entry_id = $1", [entryOf(release)])
  // As an engine from before the table left them: the entry deleted and its text vectors cleaned up, its cue rows not.
  await fixture.admin.query("UPDATE entries SET deleted = TRUE WHERE id = $1", [entryOf(standup)])
  await fixture.admin.query("DELETE FROM doc_embeddings WHERE entry_id = $1", [entryOf(standup)])
  // Forgotten through the API: deleted without the cleanup and restorable, so its rows stay.
  await forget(kept)

  await reembedStaleEmbeddings(fixture.engine)
  const rows = await cueRows(entryOf(release))
  expect(rows.map((row) => [row.cue, row.model, row.dims])).toEqual([
    ["plan the release", fixture.engine.embedder.model, EMBED_DIM],
    ["写发布说明", fixture.engine.embedder.model, EMBED_DIM],
  ])
  expect(await cueRows(entryOf(standup))).toEqual([])
  expect(cuesOf(await cueRows(entryOf(kept)))).toEqual(["plan the sprint"])
  expect(await sweepDeletedEntryCueEmbeddings(fixture.admin)).toBe(0)
})
