import { expect, test } from "vitest"

import type { CandidateFilter } from "../../recall/recall-scope.js"
import { compileCandidateFilter } from "../../recall/recall-scope.js"
import { buildQdrantFilter, entryScopeFilter, tenantScopeFilter } from "./filter.js"

/**
 * Guards against the two renderings of one scope diverging. If they did, the candidate layer and the authoritative path
 * would filter by different scopes and recall would silently lose results.
 */

const BASE: CandidateFilter = { tenant: "tenant_a", tiers: ["knowledge"] }

test.each([{ entryIds: ["entry-a", "entry-b"] }, { entryIds: [] }])("entry IDs intersect the Qdrant Space scope: $entryIds", ({ entryIds }) => {
  const scoped = { ...BASE, libraries: { ids: ["space-a"], includeUncollected: false }, entryIds }
  const filter = buildQdrantFilter({ filter: scoped, modelId: "m", entryTime: {} })
  expect(filter.must).toContainEqual({ key: "collection_id", match: { any: ["space-a"] } })
  expect(filter.must).toContainEqual({ key: "entry_id", match: { any: entryIds } })
})

function keysOf(filter: unknown): string[] {
  const must = (filter as { readonly must: readonly unknown[] }).must
  return must.flatMap((condition) => {
    if (typeof condition !== "object" || condition === null) return []
    if ("key" in condition) return [String((condition as { readonly key: unknown }).key)]
    if ("is_empty" in condition) {
      const inner = (condition as { readonly is_empty: { readonly key: string } }).is_empty
      return [inner.key]
    }
    return ["should"]
  })
}

test("the tenant, model and tier conditions are always present", () => {
  const filter = buildQdrantFilter({ filter: BASE, modelId: "hash:v1", entryTime: {} })
  expect(filter).toEqual({
    must: [
      { key: "tenant", match: { value: "tenant_a" } },
      { key: "model_id", match: { value: "hash:v1" } },
      { key: "tier", match: { any: ["knowledge"] } },
    ],
    must_not: [
      { key: "source_type", match: { value: "document_attachment" } },
      { key: "source_type", match: { value: "account_memory" } },
    ],
  })
})

test("document attachments are excluded at the candidate layer, matching the SQL invariant clause", () => {
  // Unlike deleted and superseded, `source_type` is in the payload, and attachments can be numerous. Explicitly
  // requesting attachments through `sourceTypes` is still blocked by must_not, as in SQL.
  const sql = compileCandidateFilter(BASE)
  expect(sql.clauses).toContain("en.source_type <> 'document_attachment'")

  const filter = buildQdrantFilter({
    filter: { ...BASE, sourceTypes: ["document_attachment"] },
    modelId: "m",
    entryTime: {},
  })
  expect(filter.must_not).toEqual([
    { key: "source_type", match: { value: "document_attachment" } },
    { key: "source_type", match: { value: "account_memory" } },
  ])
})

test("deleted, superseded and memory_confirmed are not pushed down and are left to the authoritative path", () => {
  // These three are invariant clauses in SQL and have no payload field. Over-matching only wastes candidate slots;
  // under-matching would lose recall results.
  const sql = compileCandidateFilter({ ...BASE, tiers: ["knowledge", "memory"] })
  expect(sql.clauses.join(" ")).toMatch(/deleted = FALSE/)
  expect(sql.clauses.join(" ")).toMatch(/memory_confirmed/)

  const keys = keysOf(buildQdrantFilter({
    filter: { ...BASE, tiers: ["knowledge", "memory"] },
    modelId: "hash:v1",
    entryTime: {},
  }))
  expect(keys).not.toContain("deleted")
  expect(keys).not.toContain("superseded_by")
  expect(keys).not.toContain("memory_confirmed")
})

test("the three library scope branches match SQL", () => {
  const onlyLibraries = buildQdrantFilter({
    filter: { ...BASE, libraries: { ids: ["lib_1", "lib_2"], includeUncollected: false } },
    modelId: "m",
    entryTime: {},
  })
  expect((onlyLibraries as { must: unknown[] }).must).toContainEqual({
    key: "collection_id",
    match: { any: ["lib_1", "lib_2"] },
  })

  const withUncollected = buildQdrantFilter({
    filter: { ...BASE, libraries: { ids: ["lib_1"], includeUncollected: true } },
    modelId: "m",
    entryTime: {},
  })
  expect((withUncollected as { must: unknown[] }).must).toContainEqual({
    should: [
      { key: "collection_id", match: { any: ["lib_1"] } },
      { is_empty: { key: "collection_id" } },
    ],
  })

  const uncollectedOnly = buildQdrantFilter({
    filter: { ...BASE, libraries: { ids: [], includeUncollected: true } },
    modelId: "m",
    entryTime: {},
  })
  expect((uncollectedOnly as { must: unknown[] }).must).toContainEqual({
    is_empty: { key: "collection_id" },
  })
})

test("`libraries: {ids: [], includeUncollected: false}` means no library is visible, not unrestricted", () => {
  const filter = buildQdrantFilter({
    filter: { ...BASE, libraries: { ids: [], includeUncollected: false } },
    modelId: "m",
    entryTime: {},
  })
  expect((filter as { must: unknown[] }).must).toContainEqual({
    key: "collection_id",
    match: { any: [] },
  })
})

test("empty array dimensions add no constraint, as in the SQL compiler", () => {
  // SQL skips empty arrays. Rendering them as an empty set would make an unfiltered request match nothing.
  const filter = buildQdrantFilter({
    filter: { ...BASE, sourceTypes: [], languages: [], tagCollections: [], topics: [] },
    modelId: "m",
    entryTime: {},
  })
  expect(keysOf(filter)).toEqual(["tenant", "model_id", "tier"])
})

test("non-empty dimensions are pushed down, and topics match any", () => {
  const filter = buildQdrantFilter({
    filter: {
      ...BASE,
      sourceTypes: ["markdown"],
      languages: ["zh", "en"],
      tagCollections: ["work"],
      topics: ["架构", "检索"],
    },
    modelId: "m",
    entryTime: {},
  })
  const must = (filter as { must: unknown[] }).must
  expect(must).toContainEqual({ key: "source_type", match: { any: ["markdown"] } })
  expect(must).toContainEqual({ key: "language", match: { any: ["zh", "en"] } })
  expect(must).toContainEqual({ key: "tag_collection", match: { any: ["work"] } })
  expect(must).toContainEqual({ key: "topics", match: { any: ["架构", "检索"] } })
})

test("the time window is a closed interval, matching >= and <= in SQL", () => {
  const filter = buildQdrantFilter({
    filter: BASE,
    modelId: "m",
    entryTime: { fromMicros: 1_786_000_000_000_000, toMicros: 1_786_100_000_000_000 },
  })
  const must = (filter as { must: unknown[] }).must
  expect(must).toContainEqual({ key: "entry_time_us", range: { gte: 1_786_000_000_000_000 } })
  expect(must).toContainEqual({ key: "entry_time_us", range: { lte: 1_786_100_000_000_000 } })
})

test("the write-path filter includes the tenant, not only entry_id", () => {
  expect(entryScopeFilter("tenant_a", "ent_1")).toEqual({
    must: [
      { key: "tenant", match: { value: "tenant_a" } },
      { key: "entry_id", match: { value: "ent_1" } },
    ],
  })
  expect(tenantScopeFilter("tenant_a")).toEqual({
    must: [{ key: "tenant", match: { value: "tenant_a" } }],
  })
})

test("path subtree and labels match SQL: absent is unrestricted, an empty set is empty, OR within a group and AND across groups", () => {
  expect(keysOf(buildQdrantFilter({ filter: BASE, modelId: "m", entryTime: {} }))).not.toContain("path_ancestors")
  expect(keysOf(buildQdrantFilter({ filter: BASE, modelId: "m", entryTime: {} }))).not.toContain("labels")

  const scoped = { ...BASE, pathAncestors: ["pnd_a", "pnd_b"], labels: [["status=draft"], ["tags=q3", "tags=q4"]] }
  const { must } = buildQdrantFilter({ filter: scoped, modelId: "m", entryTime: {} })
  expect(must).toContainEqual({ key: "path_ancestors", match: { any: ["pnd_a", "pnd_b"] } })
  expect(must).toContainEqual({ key: "labels", match: { any: ["status=draft"] } })
  expect(must).toContainEqual({ key: "labels", match: { any: ["tags=q3", "tags=q4"] } })

  const empty = { ...BASE, pathAncestors: [], labels: [[]] }
  const rendered = buildQdrantFilter({ filter: empty, modelId: "m", entryTime: {} })
  expect(rendered.must).toContainEqual({ key: "path_ancestors", match: { any: [] } })
  expect(rendered.must).toContainEqual({ key: "labels", match: { any: [] } })
  const sql = compileCandidateFilter(empty)
  expect(sql.clauses.join(" ")).toContain("pn.ancestor_ids &&")
  expect(sql.clauses.join(" ")).toContain("en.labels &&")
})

test("the read root pushdown (readRootScope) matches SQL: an unconstrained Space or an ancestor that is a root", () => {
  const scoped = { ...BASE, readRootScope: { roots: ["pnd_root"], openSpaces: ["col-own"] } }
  const { must } = buildQdrantFilter({ filter: scoped, modelId: "m", entryTime: {} })
  expect(must).toContainEqual({ should: [
    { key: "collection_id", match: { any: ["col-own"] } },
    { key: "path_ancestors", match: { any: ["pnd_root"] } },
  ] })
  const sql = compileCandidateFilter(scoped)
  const clause = sql.clauses.find((item) => item.includes("path_nodes")) ?? ""
  expect(clause).toMatch(/^\(en\.collection_id = ANY\(\$\d+::text\[\]\) OR EXISTS/u)
  expect(sql.params).toContainEqual(["col-own"])
  expect(sql.params).toContainEqual(["pnd_root"])
})
