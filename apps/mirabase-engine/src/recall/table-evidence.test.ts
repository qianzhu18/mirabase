import { createHash } from "node:crypto"
import type { Queryable } from "@mirabase/database"
import { expect, test, vi } from "vitest"

import type { Engine } from "../engine.js"
import type { ChunkHit } from "./chunk-hit.js"
import { MAX_AGGREGATE_ROWS_PER_REQUEST, MAX_COMPUTED_TABLES } from "../tables/aggregate.js"
import { tableOf } from "../tables/aggregate-test-support.js"
import { tableRangeLocator } from "../tables/locator.js"
import { PrincipalIdSchema, TenantIdSchema, type AuthContext } from "../access/auth/index.js"
import { tableEvidenceForContextRoute, tableEvidenceProjections } from "./table-evidence.js"

// Covers the three forms of table evidence (`table-evidence.ts`): the narrowing used by `/v1`, and the whole sheet,
// aggregates and "N of M rows" note the `/v2` context route adds. These tests cover size limits and that no options
// means unchanged output; route and permission cases are in `developer-api/context-table-aggregate.test.ts`. The
// database and object store are stubs; permissions are not tested here.

const auth: AuthContext = { tenant_id: TenantIdSchema.parse("tenant-tables"), principal_id: PrincipalIdSchema.parse("principal-tables"), roles: [], entitlements: [], capabilities: ["knowledge:read"] }

/**
 * An order table with `rows` rows and a stub engine that reads it. With `visible: false` the database returns nothing
 * (the caller cannot read this version).
 */
function world(rows: number, visible = true): { readonly engine: Engine; readonly hit: (entry: string) => ChunkHit } {
  const csv = ["date,region,sku,units", ...Array.from({ length: rows }, (_, index) => `2026-10-${String((index % 28) + 1).padStart(2, "0")},河内,LH-0${String((index % 3) + 1)},${String(1 + (index % 9))}`)].join("\n")
  const { sheet, grid } = tableOf(csv)
  const bytes = Buffer.from(JSON.stringify(grid))
  const stored = { ...sheet, grid_ref: "table-grids/ver/run/0.json", grid_hash: createHash("sha256").update(bytes).digest("hex") }
  const db: Queryable = { query: async <T>() => ({ rows: visible ? [{ table: { format: "csv", sheets: [stored], truncated: false } } as T] : [], rowCount: visible ? 1 : 0 }), exec: async () => [] }
  const engine = { db, l0: { getBytes: async () => bytes } } as unknown as Engine
  const locator = tableRangeLocator(sheet, { sheet: null, sheet_index: 0, row_start: 2, row_end: Math.min(rows + 1, 40), col_start: 1, col_end: 4 })
  const hit = (entry: string): ChunkHit => ({
    chunk_id: `chk-${entry}`, entry_id: `ent-${entry}`, version_id: `ver-${entry}`, seq: 0, text: "", title: `${entry}.csv`,
    source_type: "file", source_id: null, space_id: "col-a", tier: "knowledge", content_role: null, user_relation: null, relation_reason: null, score: 0.9,
    evidence: { locators: [locator] },
  } as unknown as ChunkHit)
  return { engine, hit }
}

const QUESTION = "河内一共卖了多少台"
const total = (rows: number): number => Array.from({ length: rows }, (_, index) => 1 + (index % 9)).reduce((sum, units) => sum + units, 0)

test("without options the result equals tableEvidenceProjections as used by /v1, with no whole sheet, aggregate or note", async () => {
  const { engine, hit } = world(60)
  const hits = [hit("a")]
  const plain = await tableEvidenceProjections(engine, auth, QUESTION, hits)
  const routed = await tableEvidenceForContextRoute(engine, auth, QUESTION, hits, {})
  expect([...routed.projections]).toEqual([...plain])
  expect(routed.wholeSheets.size).toBe(0)
  expect(routed.aggregates.size).toBe(0)
  expect(routed.aggregateSkips).toEqual([])
  const snippet = plain.get("chk-a")?.snippet ?? ""
  expect(snippet.startsWith("| 行 | date | region | sku | units |\n| --- |")).toBe(true)
  expect(snippet).not.toContain("Rows shown")
})

test("with aggregates requested, computes over the whole sheet, marks narrowed rows as a subset, and counts a sheet hit by several chunks once", async () => {
  const { engine, hit } = world(60)
  const hits = [hit("a"), { ...hit("a"), chunk_id: "chk-a-2" }]
  const routed = await tableEvidenceForContextRoute(engine, auth, QUESTION, hits, { aggregateQuestion: QUESTION, subsetNote: true })
  expect(routed.aggregates.size).toBe(1)
  const [aggregate] = [...routed.aggregates.values()]
  expect(aggregate?.chunkIds).toEqual(["chk-a", "chk-a-2"])
  expect(aggregate?.aggregate.summary).toContain(`Result: ${String(total(60))}`)
  expect(aggregate?.aggregate.summary).toContain("Rows: 60 of 60 rows matched the filter")
  expect(routed.aggregateSkips).toEqual([])
  for (const projection of routed.projections.values()) expect(projection.snippet).toMatch(/^Rows shown: [1-3] of 60 rows \(a subset of this table; totals cannot be taken from these rows\)\.\n\| 行 \|/u)
})

test("aggregates read aggregateQuestion, not the retrieval query used for narrowing", async () => {
  const { engine, hit } = world(12)
  const routed = await tableEvidenceForContextRoute(engine, auth, `曼谷一共卖了多少台 ${QUESTION}`, [hit("a")], { aggregateQuestion: "那河内呢" })
  expect(routed.aggregates.size).toBe(0)
  expect(routed.aggregateSkips).toEqual([])
})

test("a sheet over the per-request row limit is not aggregated, the reason is row_cap, and narrowed rows are still returned", async () => {
  const { engine, hit } = world(MAX_AGGREGATE_ROWS_PER_REQUEST)
  const routed = await tableEvidenceForContextRoute(engine, auth, QUESTION, [hit("a")], { aggregateQuestion: QUESTION, subsetNote: true })
  // The limit counts grid rows including the header: a sheet with exactly 10,000 data rows has 10,001.
  expect(routed.aggregates.size).toBe(0)
  expect(routed.aggregateSkips).toEqual(["row_cap"])
  expect(routed.projections.get("chk-a")?.snippet).toMatch(new RegExp(`^Rows shown: [1-3] of ${String(MAX_AGGREGATE_ROWS_PER_REQUEST)} rows `, "u"))
  const under = world(MAX_AGGREGATE_ROWS_PER_REQUEST - 1)
  // This case is about the row limit, not the 400 ms compute backstop: a slow CI runner can spend more than 400 ms on
  // 9,999 rows and skip with `time_budget`. The clock is frozen so only the row limit decides.
  const clock = vi.spyOn(performance, "now").mockReturnValue(0)
  const fits = await tableEvidenceForContextRoute(under.engine, auth, QUESTION, [under.hit("a")], { aggregateQuestion: QUESTION })
    .finally(() => clock.mockRestore())
  expect([...fits.aggregates.values()][0]?.aggregate.summary).toContain(`Result: ${String(total(MAX_AGGREGATE_ROWS_PER_REQUEST - 1))}`)
})

test("the size limit is shared across sheets, so later sheets are skipped once earlier ones use it up", async () => {
  const { engine, hit } = world(Math.floor(MAX_AGGREGATE_ROWS_PER_REQUEST * 0.6))
  const routed = await tableEvidenceForContextRoute(engine, auth, QUESTION, [hit("a"), hit("b")], { aggregateQuestion: QUESTION })
  expect([...routed.aggregates.values()].map((table) => table.chunkIds)).toEqual([["chk-a"]])
  expect(routed.aggregateSkips).toEqual(["row_cap"])
})

test(`同一问话最多算 ${String(MAX_COMPUTED_TABLES)} 张表`, async () => {
  const { engine, hit } = world(10)
  const hits = Array.from({ length: MAX_COMPUTED_TABLES + 2 }, (_, index) => hit(`t${String(index)}`))
  const routed = await tableEvidenceForContextRoute(engine, auth, QUESTION, hits, { aggregateQuestion: QUESTION })
  expect([...routed.aggregates.values()].map((table) => table.chunkIds[0])).toEqual(hits.slice(0, MAX_COMPUTED_TABLES).map((value) => value.chunk_id))
  expect(routed.projections.size).toBe(hits.length)
})

test("an unreadable question yields no aggregate but a reason, and a non-aggregate question yields no reason", async () => {
  const { engine, hit } = world(10)
  const unreadable = await tableEvidenceForContextRoute(engine, auth, "除了河内一共卖了多少台", [hit("a")], { aggregateQuestion: "除了河内一共卖了多少台" })
  expect(unreadable.aggregates.size).toBe(0)
  expect(unreadable.aggregateSkips).toEqual(["unrecognized_words"])
  const lookup = await tableEvidenceForContextRoute(engine, auth, "河内 2026-10-03 的 sku", [hit("a")], { aggregateQuestion: "河内 2026-10-03 的 sku" })
  expect(lookup.aggregates.size).toBe(0)
  expect(lookup.aggregateSkips).toEqual([])
})

test("when the caller cannot read the version there is no aggregate and the request is treated as changed evidence", async () => {
  const { engine, hit } = world(10, false)
  await expect(tableEvidenceForContextRoute(engine, auth, QUESTION, [hit("a")], { aggregateQuestion: QUESTION })).rejects.toMatchObject({ code: "evidence_changed", status: 409 })
})
