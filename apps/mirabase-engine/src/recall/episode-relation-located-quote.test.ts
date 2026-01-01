import { afterEach, beforeEach, expect, test } from "vitest"

import { createCloudTestFixture, type CloudTestFixture } from "../cloud-api/test-fixture.js"
import { episodeRelationProjectionBranch } from "./episode-relation-recall.js"
import { rehydrateAuthorizedRecallCandidates, type RecallAuthorityBoundary } from "./recall-authority.js"
import type { CandidateFilter } from "./recall-scope.js"

// Relations and facts share one rule for source support and location: the quote is verified against the document text
// and mapped to a chunk by byte range, so a quote that spans chunks or whose paragraph breaks were rewritten by
// chunking still recalls its relation. Version, Space, live ACL and final verification are unchanged.

let fixture: CloudTestFixture
const filter: CandidateFilter = {
  tenant: "tenant-acme", tiers: ["knowledge"],
  libraries: { ids: ["col-default-alice"], includeUncollected: false },
}
const boundary: RecallAuthorityBoundary = {
  durableFilter: filter, footprintScope: undefined, footprintCandidates: new Map<string, string>(),
  spacePrincipalId: "principal-alice",
}

beforeEach(async () => { fixture = await createCloudTestFixture() })
afterEach(async () => { await fixture.close() })

/** One version's text plus chunks located on it by byte range (`char_start`/`char_end` are UTF-8 bytes). */
async function locatedSource(
  content: string,
  chunks: readonly { readonly text: string; readonly start: number; readonly end: number }[],
): Promise<void> {
  await fixture.engine.db.query(
    `INSERT INTO entries (id, tenant, input_hash, collection_id, write_intent)
     VALUES ('source', 'tenant-acme', 'source-hash', 'col-default-alice', 'append')`,
  )
  await fixture.engine.db.query(
    "INSERT INTO versions (id, entry_id, status) VALUES ('source-version', 'source', 'published')",
  )
  await fixture.engine.db.query("UPDATE entries SET current_version_id = 'source-version' WHERE id = 'source'")
  await fixture.engine.db.query(
    "INSERT INTO documents (id, version_id, content) VALUES ('source-document', 'source-version', $1)",
    [content],
  )
  const bytes = (index: number) => Buffer.byteLength(content.slice(0, index), "utf8")
  for (const [seq, chunk] of chunks.entries()) {
    await fixture.engine.db.query(
      `INSERT INTO chunks (id, entry_id, version_id, document_id, seq, text, char_start, char_end)
       VALUES ($1, 'source', 'source-version', 'source-document', $2, $3, $4, $5)`,
      [`chunk-${seq}`, seq, chunk.text, bytes(chunk.start), bytes(chunk.end)],
    )
  }
}

async function relation(quote: string): Promise<void> {
  for (const endpoint of ["subject", "object"]) {
    await fixture.engine.db.query(
      "INSERT INTO facts (id, tenant, kind, statement, sources) VALUES ($1, 'tenant-acme', 'decision', $2, '[]'::jsonb)",
      [`relation-${endpoint}`, endpoint],
    )
  }
  await fixture.engine.db.query(
    `INSERT INTO episode_relations (id, tenant, subject_fact_id, object_fact_id, predicate, sources)
     VALUES ('relation', 'tenant-acme', 'relation-subject', 'relation-object', 'alpine migration', $1::jsonb)`,
    [JSON.stringify([{ rawEventId: "source", quote }])],
  )
}

function candidates() {
  return episodeRelationProjectionBranch(fixture.engine, "alpine migration", filter, 24)
}

test("a relation quote spanning two chunks maps to the chunk where it starts, and authority verification accepts it", async () => {
  // Given: the two chunks overlap only briefly; the quote starts in the first and ends in the second, and neither
  // contains it whole.
  const content = `${"甲".repeat(40)}我在四月决定搬家并且预算保留两成${"乙".repeat(40)}`
  const quoteStart = content.indexOf("我在四月")
  const quote = "我在四月决定搬家并且预算保留两成"
  await locatedSource(content, [
    { text: content.slice(0, quoteStart + 6), start: 0, end: quoteStart + 6 },
    { text: content.slice(quoteStart + 4), start: quoteStart + 4, end: content.length },
  ])
  await relation(quote)

  // When: the relation branch selects chunks.
  const selected = await candidates()

  // Then: the relation is recalled and cites the chunk that holds the quote's first character.
  expect(selected).toMatchObject([{ chunkId: "chunk-0", sourceQuotes: [quote] }])
  // And: authority verification accepts it by the same rule.
  const hits = await rehydrateAuthorizedRecallCandidates(fixture.engine, selected, boundary)
  expect(hits).toHaveLength(1)
  expect(hits[0]?.sourceQuotes).toEqual([quote])
  // But: once the quote is no longer at that position in the text, verification rejects it.
  await fixture.engine.db.query("UPDATE documents SET content = '正文已经更改。' WHERE id = 'source-document'")
  expect(await rehydrateAuthorizedRecallCandidates(fixture.engine, selected, boundary)).toEqual([])
})

test("a quote whose paragraph breaks were rewritten by chunking is still located by the document text", async () => {
  // Given: the text separates paragraphs with "\n\n\n" and full-width indentation; the chunk text rewrites the breaks
  // as "\n\n".
  const content = "我们最终决定采用方案乙。\n\n\n预算上限定为三十万元。\n\n　　负责人是王小明。"
  const quote = "采用方案乙。\n\n\n预算上限"
  await locatedSource(content, [
    { text: "我们最终决定采用方案乙。\n\n预算上限定为三十万元。\n\n负责人是王小明。", start: 0, end: content.length },
  ])
  await relation(quote)

  const selected = await candidates()

  expect(selected).toMatchObject([{ chunkId: "chunk-0", sourceQuotes: [quote] }])
  expect(await rehydrateAuthorizedRecallCandidates(fixture.engine, selected, boundary)).toHaveLength(1)
})

test("locating by document text does not bypass the Space check", async () => {
  const content = `${"甲".repeat(40)}我在四月决定搬家并且预算保留两成${"乙".repeat(40)}`
  const quoteStart = content.indexOf("我在四月")
  await locatedSource(content, [
    { text: content.slice(0, quoteStart + 6), start: 0, end: quoteStart + 6 },
    { text: content.slice(quoteStart + 4), start: quoteStart + 4, end: content.length },
  ])
  await relation("我在四月决定搬家并且预算保留两成")
  const selected = await candidates()
  expect(selected).toHaveLength(1)

  // When: the entry moves to another Space during the rerank window.
  await fixture.engine.db.query("UPDATE entries SET collection_id = 'col-default-carol' WHERE id = 'source'")

  // Then: verification rejects it under the current scope.
  expect(await candidates()).toEqual([])
  expect(await rehydrateAuthorizedRecallCandidates(fixture.engine, selected, boundary)).toEqual([])
})
