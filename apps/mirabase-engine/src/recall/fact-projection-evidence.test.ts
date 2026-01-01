import { afterEach, beforeEach, describe, expect, test } from "vitest"

import { createCloudTestFixture, type CloudTestFixture } from "../cloud-api/test-fixture.js"
import { factProjectionBranch, factTermPatterns } from "./fact-projection-recall.js"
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

async function fact(id: string, sources: unknown, statement = "alpine migration"): Promise<void> {
  await fixture.engine.db.query(
    "INSERT INTO facts (id, tenant, kind, statement, sources) VALUES ($1, 'tenant-acme', 'decision', $2, $3::jsonb)",
    [id, statement, JSON.stringify(sources)],
  )
}

function candidates(limit = 24) {
  return factProjectionBranch(fixture.engine, "alpine migration", filter, "memory-facts", limit)
}

test("routes a fact to the chunk containing its literal source quote, not the first chunk", async () => {
  await source(["无关的封面与目录。", "我在四月决定搬家，预算保留 20%_。"])
  await fact("fact", [{ rawEventId: "source", quote: "我在四月决定搬家" }])
  expect(await candidates()).toMatchObject([{ chunkId: "chunk-1", projection: { source_quote: "我在四月决定搬家" } }])
})

test("keeps a valid later source for the same Entry when the first source quote is stale", async () => {
  await source(["我在四月决定搬家。"])
  await fact("fact", [
    { rawEventId: "source", quote: "这里已经没有这句话" },
    { rawEventId: "source", quote: "我在四月决定搬家" },
  ])
  expect(await candidates()).toMatchObject([{ chunkId: "chunk-0", projection: { source_quote: "我在四月决定搬家" } }])
})

test.each([
  undefined, "", " \n\t ", 123, ["原文"], { text: "原文" }, "不存在的原文",
])("rejects a fact without a supported source quote (%j)", async (quote) => {
  await source(["原文包含 123，但数字字段不是引文。"])
  await fact("fact", [{ rawEventId: "source", ...(quote === undefined ? {} : { quote }) }])
  expect(await candidates()).toEqual([])
})

test("quote matching treats percent and underscore as literal characters", async () => {
  await source(["预算是 20xx。", "预算是 20%_。"])
  await fact("fact", [{ rawEventId: "source", quote: "20%_" }])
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
  await fact("fact", [{ rawEventId: "source", quote: "我在四月决定搬家" }])
  expect(await candidates()).toEqual([])
})

test("invalid high-ranking facts cannot consume the fact limit before source validation", async () => {
  await source(["真实的来源。"])
  for (let index = 0; index < 25; index += 1) {
    await fact(`invalid-${index}`, [{ rawEventId: "source", quote: "伪造的引文" }])
  }
  await fact("valid", [{ rawEventId: "source", quote: "真实的来源" }], "alpine")
  expect(await candidates(1)).toMatchObject([{ projection: { fact_id: "valid" } }])
})

test("rejects an orphan document before selecting the representative chunk", async () => {
  await source(["真实的来源。", "真实的来源。"])
  await fixture.engine.db.query("UPDATE chunks SET document_id = 'missing-document' WHERE id = 'chunk-0'")
  await fact("fact", [{ rawEventId: "source", quote: "真实的来源" }])
  expect(await candidates()).toMatchObject([{ chunkId: "chunk-1" }])
})

test("rechecks the quote against authoritative text before returning an already selected candidate", async () => {
  await source(["真实的来源。"])
  await fact("fact", [{ rawEventId: "source", quote: "真实的来源" }])
  const selected = await candidates()
  expect(selected).toHaveLength(1)
  await fixture.engine.db.query("UPDATE chunks SET text = '正文已经更改。' WHERE id = 'chunk-0'")
  expect(await rehydrateAuthorizedRecallCandidates(fixture.engine, selected, {
    durableFilter: filter, footprintScope: undefined, footprintCandidates: new Map(),
    spacePrincipalId: "principal-alice",
  })).toEqual([])
})

async function locatedSource(content: string, chunks: readonly { readonly text: string; readonly start: number; readonly end: number }[]): Promise<void> {
  await source([])
  await fixture.engine.db.query("UPDATE documents SET content = $1 WHERE id = 'source-document'", [content])
  for (const [seq, chunk] of chunks.entries()) {
    const bytes = (index: number) => Buffer.byteLength(content.slice(0, index), "utf8")
    await fixture.engine.db.query(
      `INSERT INTO chunks (id, entry_id, version_id, document_id, seq, text, char_start, char_end)
       VALUES ($1, 'source', 'source-version', 'source-document', $2, $3, $4, $5)`,
      [`chunk-${seq}`, seq, chunk.text, bytes(chunk.start), bytes(chunk.end)],
    )
  }
}

test("a verbatim quote that crosses a chunk boundary routes to the chunk where the quote starts (audit B-05d)", async () => {
  // Given: two chunks with a short overlap; the quote starts in the first and ends in the second.
  const content = `${"甲".repeat(40)}我在四月决定搬家并且预算保留两成${"乙".repeat(40)}`
  const quoteStart = content.indexOf("我在四月")
  await locatedSource(content, [
    { text: content.slice(0, quoteStart + 6), start: 0, end: quoteStart + 6 },
    { text: content.slice(quoteStart + 4), start: quoteStart + 4, end: content.length },
  ])
  await fact("fact", [{ rawEventId: "source", quote: "我在四月决定搬家并且预算保留两成" }])

  // Then: the fact is recallable and cites the chunk that holds the quote's first character.
  const selected = await candidates()
  expect(selected).toMatchObject([{ chunkId: "chunk-0", projection: { source_quote: "我在四月决定搬家并且预算保留两成" } }])

  // And: the authority recheck accepts the same placement instead of dropping the fact again.
  const boundary = {
    durableFilter: filter, footprintScope: undefined, footprintCandidates: new Map<string, string>(),
    spacePrincipalId: "principal-alice",
  }
  expect(await rehydrateAuthorizedRecallCandidates(fixture.engine, selected, boundary)).toHaveLength(1)
  // But: once the document no longer carries the quote at that place, the recheck rejects it.
  await fixture.engine.db.query("UPDATE documents SET content = '正文已经更改。' WHERE id = 'source-document'")
  expect(await rehydrateAuthorizedRecallCandidates(fixture.engine, selected, boundary)).toEqual([])
})

test("a quote copied from the document across a wider paragraph gap than the chunk text still routes (audit B-05c)", async () => {
  // Given: the document has "\n\n\n" and a full-width indent; the chunk text joins paragraphs with "\n\n".
  const content = "我们最终决定采用方案乙。\n\n\n预算上限定为三十万元。\n\n　　负责人是王小明。"
  await locatedSource(content, [{ text: "我们最终决定采用方案乙。\n\n预算上限定为三十万元。\n\n负责人是王小明。", start: 0, end: content.length }])
  await fact("fact", [{ rawEventId: "source", quote: "采用方案乙。\n\n\n预算上限" }])
  expect(await candidates()).toMatchObject([{ chunkId: "chunk-0" }])
})

test("statement matching treats _ in a query token as a literal character", async () => {
  // Given: a statement that only matches "a_b" if "_" were a LIKE wildcard.
  await source(["axb 计划写在这里。"])
  await fact("fact", [{ rawEventId: "source", quote: "axb 计划" }], "axb 计划")
  expect(await factProjectionBranch(fixture.engine, "a_b", filter, "memory-facts", 24)).toEqual([])
  expect(await factProjectionBranch(fixture.engine, "axb", filter, "memory-facts", 24)).toMatchObject([{ chunkId: "chunk-0" }])
})

describe("fact terms in the funnel tier", () => {
  const strict = (query: string, context?: string) =>
    factProjectionBranch(fixture.engine, query, filter, "memory-facts", 24, context, undefined, true)

  test("Latin terms get word boundaries and short ones are dropped; digits and non-ASCII terms have no length limit", () => {
    expect(factTermPatterns(["sister", "i", "ok", "q3", "2023", "12", "深海", "café"]))
      .toEqual(["\\ysister\\y", "\\y2023\\y", "\\y12\\y", "深海", "café"])
  })

  test("the default path matches `i` and `a` as substrings of almost every statement; the funnel tier does not", async () => {
    await source(["Mina likes painting."])
    await fact("fact", [{ rawEventId: "source", quote: "Mina likes painting" }], "Mina likes painting")
    expect(await factProjectionBranch(fixture.engine, "i a", filter, "memory-facts", 24)).toMatchObject([{ chunkId: "chunk-0" }])
    expect(await strict("i a")).toEqual([])
  })

  test("a word boundary stops `art` from matching `party`; whole words still match, case-insensitively", async () => {
    await source(["Mina threw a birthday party."])
    await fact("fact", [{ rawEventId: "source", quote: "Mina threw a birthday party" }], "Mina threw a birthday party")
    expect(await strict("art")).toEqual([])
    expect(await strict("PARTY")).toMatchObject([{ chunkId: "chunk-0" }])
  })

  test("Chinese terms still match as substrings", async () => {
    await source(["王小明负责预算。"])
    await fact("fact", [{ rawEventId: "source", quote: "王小明负责预算" }], "王小明负责预算")
    expect(await strict("预算")).toMatchObject([{ chunkId: "chunk-0" }])
  })

  test("content terms from the context follow the same rule", async () => {
    await source(["Mina threw a birthday party."])
    await fact("fact", [{ rawEventId: "source", quote: "Mina threw a birthday party" }], "Mina threw a birthday party")
    expect(await strict("zzz", "the birthday")).toMatchObject([{ chunkId: "chunk-0" }])
    expect(await strict("zzz", "the")).toEqual([])
  })
})
