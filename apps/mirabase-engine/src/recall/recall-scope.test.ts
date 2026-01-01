import { describe, expect, test } from "vitest"

import { compileCandidateFilter, DOCUMENT_ATTACHMENT_SOURCE_TYPE, type CandidateFilter } from "./recall-scope.js"

// Tests for the compiler from the neutral scope descriptor to PostgreSQL. Its output feeds both candidate retrieval and
// the authoritative recheck, and a wrong clause silently shows too much or too little, so each invariant and
// placeholder is pinned.

const base: CandidateFilter = { tenant: "tenant_a", tiers: ["knowledge"] }

test.each([{ entryIds: ["entry-a", "entry-b"] }, { entryIds: [] }])("entry IDs constrain SQL before selection: $entryIds", ({ entryIds }) => {
  const filter = { ...base, libraries: { ids: ["space-a"], includeUncollected: false }, entryIds }
  const { clauses, params } = compileCandidateFilter(filter)
  expect(clauses).toContain("en.collection_id = ANY($3::text[])")
  expect(clauses).toContain("en.id = ANY($4::text[])")
  expect(params).toEqual(["tenant_a", ["knowledge"], ["space-a"], entryIds])
})

/** The `$n` placeholders in the clauses, in order of appearance. */
function placeholders(clauses: readonly string[]): number[] {
  return clauses.flatMap((clause) => [...clause.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])))
}

describe("invariants independent of the request", () => {
  test("the tenant is always $1 and always present", () => {
    const compiled = compileCandidateFilter(base)
    expect(compiled.clauses[0]).toBe("en.tenant = $1")
    expect(compiled.params[0]).toBe("tenant_a")
  })

  test("the liveness and supersede filters are always present", () => {
    const { clauses } = compileCandidateFilter(base)
    expect(clauses).toContain("en.deleted = FALSE")
    expect(clauses).toContain("en.superseded_by IS NULL")
  })

  test("unconfirmed memory never reaches any retrieval surface", () => {
    // The clause is a tautology for `tiers=['knowledge']`, so every surface can share this one compiler.
    const { clauses } = compileCandidateFilter({ ...base, tiers: ["knowledge", "memory"] })
    expect(clauses).toContain(
      "(en.tier = 'knowledge' OR (en.tier = 'memory' AND en.memory_confirmed = TRUE))",
    )
  })

  test("document attachments never reach any retrieval surface, even when requested by source type", () => {
    // Images pasted into a writing draft are attachments of the document, not library entries: recall, answer evidence
    // and MCP never see them. This is an invariant, not an optional filter: naming the type in `sourceTypes` only ANDs
    // with this always-false clause.
    const { clauses } = compileCandidateFilter({ ...base, sourceTypes: [DOCUMENT_ATTACHMENT_SOURCE_TYPE] })
    expect(clauses).toContain("en.source_type <> 'document_attachment'")
  })

  test("private account memory never enters generic or legacy recall, even when requested by source type", () => {
    const { clauses } = compileCandidateFilter({ ...base, tiers: ["memory"], sourceTypes: ["account_memory"] })
    expect(clauses).toContain("en.source_type <> 'account_memory'")
  })
})

describe("library scope", () => {
  test("omitted means unrestricted: no collection clause is generated", () => {
    const { clauses } = compileCandidateFilter(base)
    expect(clauses.some((clause) => clause.includes("collection_id"))).toBe(false)
  })

  test("an empty set without uncollected matches nothing instead of the whole tenant", () => {
    // This is the case where the caller can see no library. Reading the empty set as unrestricted would silently search
    // the whole tenant.
    const { clauses, params } = compileCandidateFilter({
      ...base,
      libraries: { ids: [], includeUncollected: false },
    })
    expect(clauses).toContain("en.collection_id = ANY($3::text[])")
    expect(params[2]).toEqual([])
  })

  test("specific libraries plus uncollected are ORed", () => {
    const { clauses, params } = compileCandidateFilter({
      ...base,
      libraries: { ids: ["lib_1"], includeUncollected: true },
    })
    expect(clauses.some((clause) =>
      clause.includes("en.collection_id = ANY($3::text[])")
      && clause.includes("legacy_default_space"),
    )).toBe(true)
    expect(params[2]).toEqual(["lib_1"])
  })

  test("the default Space alone matches the stable legacy default Space and uses no parameter", () => {
    const { clauses, params } = compileCandidateFilter({
      ...base,
      libraries: { ids: [], includeUncollected: true },
    })
    expect(clauses.some((clause) => clause.includes("legacy_default_space"))).toBe(true)
    // Only the tenant and tiers parameters: the clause is a pure literal.
    expect(params).toHaveLength(2)
  })
})

describe("optional filters", () => {
  test("an empty array generates no clause, like an omitted field", () => {
    const { clauses } = compileCandidateFilter({
      ...base,
      sourceTypes: [],
      languages: [],
      tagCollections: [],
      topics: [],
    })
    // Includes both non-knowledge source exclusions and the per-tier confirmation gate.
    expect(clauses).toHaveLength(7)
  })

  test("each filter generates its own clause", () => {
    const { clauses } = compileCandidateFilter({
      ...base,
      sourceTypes: ["note"],
      languages: ["zh"],
      tagCollections: ["c1"],
      topics: ["t1"],
      entryTimeFrom: "2026-01-01T00:00:00Z",
      entryTimeTo: "2026-02-01T00:00:00Z",
    })
    const joined = clauses.join("\n")
    expect(joined).toContain("en.source_type = ANY(")
    expect(joined).toContain("lang.meta->>'language' = ANY(")
    expect(joined).toContain("et.collection = ANY(")
    expect(joined).toContain("et.topics ?| ")
    expect(joined).toContain("COALESCE(en.occurred_at, en.created_at) >= ")
    expect(joined).toContain("COALESCE(en.occurred_at, en.created_at) <= ")
  })

  test("language and tags use EXISTS, not JOIN", () => {
    // The clauses are reused by several SQL statements; the `entry_vector` CTE has no `documents` or `event_tags`. Only
    // subqueries that reference `en` alone work everywhere.
    const { clauses } = compileCandidateFilter({
      ...base,
      languages: ["zh"],
      tagCollections: ["c1"],
    })
    const extra = clauses.filter((clause) => clause.includes("documents") || clause.includes("event_tags"))
    expect(extra).toHaveLength(2)
    for (const clause of extra) expect(clause.startsWith("EXISTS (")).toBe(true)
  })
})

test("placeholders are contiguous and match params one to one", () => {
  // An off-by-one positional parameter still executes: it matches a library id as a language and silently returns
  // nothing.
  const compiled = compileCandidateFilter({
    ...base,
    tiers: ["knowledge", "memory"],
    libraries: { ids: ["lib_1"], includeUncollected: false },
    sourceTypes: ["note"],
    languages: ["zh"],
    tagCollections: ["c1"],
    topics: ["t1"],
    entryTimeFrom: "2026-01-01T00:00:00Z",
    entryTimeTo: "2026-02-01T00:00:00Z",
  })
  const used = placeholders(compiled.clauses)
  expect(used).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9])
  expect(compiled.params).toHaveLength(9)
  expect(compiled.params).toEqual([
    "tenant_a",
    ["knowledge", "memory"],
    ["lib_1"],
    ["note"],
    ["zh"],
    ["c1"],
    ["t1"],
    "2026-01-01T00:00:00Z",
    "2026-02-01T00:00:00Z",
  ])
})

test("the descriptor is read-only input: compiling does not mutate it", () => {
  const filter: CandidateFilter = {
    ...base,
    libraries: { ids: ["lib_1"], includeUncollected: false },
    topics: ["t1"],
  }
  const snapshot = JSON.stringify(filter)
  compileCandidateFilter(filter)
  compileCandidateFilter(filter)
  expect(JSON.stringify(filter)).toBe(snapshot)
})

test("path subtree and labels: omitted adds no clause, an empty set is not skipped, clauses reference only en", () => {
  expect(compileCandidateFilter(base).clauses.join(" ")).not.toMatch(/path_nodes|en\.labels/u)

  const { clauses, params } = compileCandidateFilter({ ...base, pathAncestors: ["pnd_a"], labels: [["a=1", "a=2"], ["b=1"]] })
  const path = clauses.find((clause) => clause.includes("path_nodes")) ?? ""
  expect(path).toContain("pn.entry_id = en.id")
  expect(path).toContain("pn.ancestor_ids && $3::text[]")
  expect(clauses.filter((clause) => clause.startsWith("en.labels &&"))).toEqual(["en.labels && $4::text[]", "en.labels && $5::text[]"])
  expect(params.slice(2)).toEqual([["pnd_a"], ["a=1", "a=2"], ["b=1"]])

  // An empty set matches nothing; it must not degrade to unrestricted.
  const empty = compileCandidateFilter({ ...base, pathAncestors: [], labels: [[]] })
  expect(empty.params.slice(2)).toEqual([[], []])
  expect(empty.clauses.filter((clause) => /path_nodes|en\.labels/u.test(clause))).toHaveLength(2)
})
