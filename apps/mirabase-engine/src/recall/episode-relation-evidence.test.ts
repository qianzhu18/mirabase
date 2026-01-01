import { afterEach, beforeEach, expect, test } from "vitest"

import { createCloudTestFixture, type CloudTestFixture } from "../cloud-api/test-fixture.js"
import { episodeRelationProjectionBranch } from "./episode-relation-recall.js"
import { selectAuthorizedRecallHits } from "./recall-selection.js"
import { rrfFuse } from "./recall-candidates.js"
import { rehydrateAuthorizedRecallCandidates } from "./recall-authority.js"
import type { CandidateFilter } from "./recall-scope.js"

let fixture: CloudTestFixture
const filter: CandidateFilter = {
  tenant: "tenant-acme", tiers: ["knowledge"],
  libraries: { ids: ["col-default-alice"], includeUncollected: false },
}

beforeEach(async () => { fixture = await createCloudTestFixture() })
afterEach(async () => { await fixture.close() })

async function source(texts: readonly string[]): Promise<void> {
  await fixture.engine.db.query(
    `INSERT INTO entries (id, tenant, input_hash, collection_id, write_intent)
     VALUES ('source', 'tenant-acme', 'source-hash', 'col-default-alice', 'append')`,
  )
  await fixture.engine.db.query(
    "INSERT INTO versions (id, entry_id, status) VALUES ('source-version', 'source', 'published')",
  )
  await fixture.engine.db.query(
    "UPDATE entries SET current_version_id = 'source-version' WHERE id = 'source'",
  )
  await fixture.engine.db.query(
    "INSERT INTO documents (id, version_id, content) VALUES ('source-document', 'source-version', $1)",
    [texts.join("\n")],
  )
  for (const [seq, text] of texts.entries()) {
    await fixture.engine.db.query(
      `INSERT INTO chunks (id, entry_id, version_id, document_id, seq, text)
       VALUES ($1, 'source', 'source-version', 'source-document', $2, $3)`,
      [`chunk-${seq}`, seq, text],
    )
  }
}

async function relation(id: string, sources: unknown, predicate = "alpine migration"): Promise<void> {
  for (const endpoint of ["subject", "object"]) {
    await fixture.engine.db.query(
      "INSERT INTO facts (id, tenant, kind, statement, sources) VALUES ($1, 'tenant-acme', 'decision', $2, '[]'::jsonb)",
      [`${id}-${endpoint}`, endpoint],
    )
  }
  await fixture.engine.db.query(
    `INSERT INTO episode_relations (id, tenant, subject_fact_id, object_fact_id, predicate, sources)
     VALUES ($1, 'tenant-acme', $2, $3, $4, $5::jsonb)`,
    [id, `${id}-subject`, `${id}-object`, predicate, JSON.stringify(sources)],
  )
}

function candidates(limit = 24) {
  return episodeRelationProjectionBranch(fixture.engine, "alpine migration", filter, limit)
}

test("routes a relation to the chunk containing its literal source quote, not the first chunk", async () => {
  await source(["无关的封面与目录。", "我在四月决定搬家，预算保留 20%_。"])
  await relation("fact", [{ rawEventId: "source", quote: "我在四月决定搬家" }])
  expect(await candidates()).toMatchObject([{ chunkId: "chunk-1", sourceQuotes: ["我在四月决定搬家"] }])
})

test("keeps a valid later source for the same Entry when the first source quote is stale", async () => {
  await source(["我在四月决定搬家。"])
  await relation("fact", [
    { rawEventId: "source", quote: "这里已经没有这句话" },
    { rawEventId: "source", quote: "我在四月决定搬家" },
  ])
  expect(await candidates()).toMatchObject([{ chunkId: "chunk-0", sourceQuotes: ["我在四月决定搬家"] }])
})

test.each([
  undefined, "", " \n\t ", 123, ["原文"], { text: "原文" }, "不存在的原文",
])("rejects a relation without a supported source quote (%j)", async (quote) => {
  await source(["原文包含 123，但数字字段不是引文。"])
  await relation("fact", [{ rawEventId: "source", ...(quote === undefined ? {} : { quote }) }])
  expect(await candidates()).toEqual([])
})

test("quote matching treats percent and underscore as literal characters", async () => {
  await source(["预算是 20xx。", "预算是 20%_。"])
  await relation("fact", [{ rawEventId: "source", quote: "20%_" }])
  expect(await candidates()).toMatchObject([{ chunkId: "chunk-1" }])
})

test("rejects stale quotes even when they still occur in an old Version", async () => {
  await source(["现行计划与旧版不同。"])
  await fixture.engine.db.query(
    "INSERT INTO versions (id, entry_id, status) VALUES ('old-version', 'source', 'published')",
  )
  await fixture.engine.db.query(
    "INSERT INTO documents (id, version_id, content) VALUES ('old-document', 'old-version', '我在四月决定搬家')",
  )
  await fixture.engine.db.query(
    `INSERT INTO chunks (id, entry_id, version_id, document_id, seq, text)
     VALUES ('old-chunk', 'source', 'old-version', 'old-document', 0, '我在四月决定搬家')`,
  )
  await relation("fact", [{ rawEventId: "source", quote: "我在四月决定搬家" }])
  expect(await candidates()).toEqual([])
})

test("invalid high-ranking relations cannot consume the relation limit before source validation", async () => {
  await source(["真实的来源。"])
  for (let index = 0; index < 25; index += 1) {
    await relation(`invalid-${index}`, [{ rawEventId: "source", quote: "伪造的引文" }])
  }
  await relation("valid", [{ rawEventId: "source", quote: "真实的来源" }], "alpine")
  expect(await candidates(1)).toMatchObject([{ sourceQuotes: ["真实的来源"] }])
})

test("rejects an orphan document before selecting the representative chunk", async () => {
  await source(["真实的来源。", "真实的来源。"])
  await fixture.engine.db.query("UPDATE chunks SET document_id = 'missing-document' WHERE id = 'chunk-0'")
  await relation("fact", [{ rawEventId: "source", quote: "真实的来源" }])
  expect(await candidates()).toMatchObject([{ chunkId: "chunk-1" }])
})

test("rechecks the quote against authoritative text before returning an already selected candidate", async () => {
  await source(["真实的来源。"])
  await relation("fact", [{ rawEventId: "source", quote: "真实的来源" }])
  const selected = await candidates()
  expect(selected).toHaveLength(1)
  await fixture.engine.db.query("UPDATE chunks SET text = '正文已经更改。' WHERE id = 'chunk-0'")
  expect(await rehydrateAuthorizedRecallCandidates(fixture.engine, selected, {
    durableFilter: filter, footprintScope: undefined, footprintCandidates: new Map(),
    spacePrincipalId: "principal-alice",
  })).toEqual([])
})


test.each(["subject", "object"])("accepts verified %s endpoint quotes without relation-owned sources", async (endpoint) => {
  await source(["来源端点的原始记录。"])
  await relation("relation", [])
  await fixture.engine.db.query("UPDATE facts SET sources = $2::jsonb WHERE id = $1", [
    `relation-${endpoint}`, JSON.stringify([{ rawEventId: "source", quote: "来源端点的原始记录" }]),
  ])
  expect(await candidates()).toMatchObject([{ sourceQuotes: ["来源端点的原始记录"] }])
})

test("keeps source guards through fusion and final authority after reranking", async () => {
  await source(["关系对应的原文。", "另一段独立候选。"])
  await relation("relation", [{ rawEventId: "source", quote: "关系对应的原文" }])
  const selected = rrfFuse([await candidates(), [{ chunkId: "chunk-1", entryId: "source", score: 0.1 }]])
  const result = await selectAuthorizedRecallHits({
    engine: { ...fixture.engine, reranker: {
      model: "test:source-change",
      async rerank(_query, documents, topN) {
        await fixture.engine.db.query("UPDATE chunks SET text = '关系原文已经不存在。' WHERE id = 'chunk-0'")
        return documents.slice(0, topN).map((document) => ({ index: document.index, score: 0.9 }))
      },
    } },
    traceId: "trc_relation_source", query: "alpine migration", candidates: selected,
    boundary: { durableFilter: filter, footprintScope: undefined, footprintCandidates: new Map(), spacePrincipalId: "principal-alice" },
    rerankPool: 10, rerankTopN: (size) => size, rerankMinScore: undefined, topK: 10, maxChunksPerEntry: 2,
  })
  expect(result.hits.map((hit) => hit.chunk_id)).toEqual(["chunk-1"])
  expect(result.funnel).toMatchObject({ authorized_count: 2, truncated_count: 2, final_count: 1 })
})


test("authority retains a valid alternative quote and rejects an empty guard", async () => {
  await source(["仍然有效的来源原文。"])
  const boundary = {
    durableFilter: filter, footprintScope: undefined, footprintCandidates: new Map<string, string>(),
    spacePrincipalId: "principal-alice",
  }
  const base = { chunkId: "chunk-0", entryId: "source", score: 0.1 }
  const hits = await rehydrateAuthorizedRecallCandidates(fixture.engine, [
    { ...base, sourceQuotes: ["失效来源", "仍然有效的来源原文"] },
  ], boundary)
  expect(hits).toHaveLength(1)
  expect(hits[0]?.sourceQuotes).toEqual(["仍然有效的来源原文"])
  expect(await rehydrateAuthorizedRecallCandidates(fixture.engine, [{ ...base, sourceQuotes: [] }], boundary)).toEqual([])
})

test("predicate matching treats _ in a query token as a literal character", async () => {
  // Given: a predicate that only matches "a_b" if "_" were a LIKE wildcard.
  await source(["axb 的关系写在这里。"])
  await relation("relation", [{ rawEventId: "source", quote: "axb 的关系" }], "axb 关系")
  expect(await episodeRelationProjectionBranch(fixture.engine, "a_b", filter, 24)).toEqual([])
  expect(await episodeRelationProjectionBranch(fixture.engine, "axb", filter, 24)).toMatchObject([{ chunkId: "chunk-0" }])
})
