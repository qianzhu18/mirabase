import { describe, expect, test } from "vitest"

import { buildQdrantFilter } from "../search-projection/qdrant/filter.js"
import { compileLabelExpression, labelExpressionPushdown, type LabelExpression } from "./label-expression.js"
import { compileCandidateFilter } from "./recall-scope.js"

// The two renderings of `filter.where`. SQL is authoritative: results always satisfy it. The vector index rendering may
// only widen, never narrow; these tests pin which parts are pushed down. Nested filters and `must_not` admit points
// that lack the field.

const draft: LabelExpression = { kind: "in", key: "status", values: ["draft"] }
const archived: LabelExpression = { kind: "exists", key: "archived" }
const priority: LabelExpression = { kind: "number_range", key: "priority", bounds: { gte: 3 } }

describe("pushdown", () => {
  test("pushes `in` down unchanged; `exists` and ranges are not pushed down", () => {
    expect(labelExpressionPushdown(draft, "labels")).toEqual({ condition: { key: "labels", match: { any: ["status=draft"] } }, exact: true })
    expect(labelExpressionPushdown(archived, "labels")).toBeUndefined()
    expect(labelExpressionPushdown(priority, "labels")).toBeUndefined()
  })

  test("`and` keeps the parts that can be pushed down and is marked inexact; `or` is dropped when any branch cannot be pushed down", () => {
    expect(labelExpressionPushdown({ kind: "and", items: [draft, priority] }, "labels"))
      .toEqual({ condition: { must: [{ key: "labels", match: { any: ["status=draft"] } }] }, exact: false })
    expect(labelExpressionPushdown({ kind: "or", items: [draft, priority] }, "labels")).toBeUndefined()
    expect(labelExpressionPushdown({ kind: "or", items: [draft, draft] }, "labels")?.exact).toBe(true)
  })

  test("`not` is pushed down only when its operand is exact", () => {
    expect(labelExpressionPushdown({ kind: "not", item: draft }, "labels"))
      .toEqual({ condition: { must_not: [{ key: "labels", match: { any: ["status=draft"] } }] }, exact: true })
    expect(labelExpressionPushdown({ kind: "not", item: { kind: "and", items: [draft, priority] } }, "labels")).toBeUndefined()
    expect(labelExpressionPushdown({ kind: "not", item: archived }, "labels")).toBeUndefined()
  })

  test("the pushdown joins the other conditions under `must` in the vector index filter", () => {
    const filter = buildQdrantFilter({
      filter: { tenant: "t", tiers: ["knowledge"], labelExpression: { kind: "not", item: draft } }, modelId: "m", entryTime: {},
    })
    expect(filter.must.at(-1)).toEqual({ must_not: [{ key: "labels", match: { any: ["status=draft"] } }] })
  })
})

describe("SQL", () => {
  test("SQL is parameterized: keys and values are parameters, and CASE guards range casts so an unparsable value raises no error", () => {
    const params: unknown[] = []
    const sql = compileLabelExpression({ kind: "and", items: [draft, { kind: "not", item: archived }, priority] }, (value) => params.push(value))
    expect(sql).not.toContain("status")
    expect(sql).toContain("NOT EXISTS")
    expect(sql).toContain("CASE WHEN")
    expect(params).toEqual([["status=draft"], "archived=", "priority=", 10, "3"])
  })

  test("compiles into the descriptor after the other conditions with consecutive parameter positions", () => {
    const compiled = compileCandidateFilter({ tenant: "t", tiers: ["knowledge"], labels: [["a=1"]], labelExpression: draft })
    expect(compiled.clauses.at(-1)).toBe(`COALESCE(en.labels && $${String(compiled.params.length)}::text[], FALSE)`)
    expect(compiled.params.at(-1)).toEqual(["status=draft"])
  })

  test("the descriptor SQL is unchanged when `where` is omitted", () => {
    const filter = { tenant: "t", tiers: ["knowledge"], labels: [["a=1"]] }
    expect(compileCandidateFilter({ ...filter })).toEqual(compileCandidateFilter(filter))
    expect(compileCandidateFilter(filter).clauses.some((clause) => clause.includes("unnest"))).toBe(false)
  })
})
