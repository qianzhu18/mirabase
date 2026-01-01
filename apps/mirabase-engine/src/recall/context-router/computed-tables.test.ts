import { expect, test } from "vitest"

import type { TableAggregateAlternative } from "../table-evidence.js"
import { COMPUTED_TABLE_MARKER, type TableAggregate } from "../../tables/aggregate.js"
import type { ChunkHit } from "../chunk-hit.js"
import { computedTableOptions } from "./route-context.js"

// The step before computed table aggregates are handed to packing (`computedTableOptions` in `route-context.ts`): an
// aggregate follows only chunks that survive the final check. The table is read after the first rehydration, and
// another authorization rehydration by content follows; if the caller loses the table in between, the computed result
// must not be given.

const aggregate = (result: string): TableAggregate => ({
  summary: [COMPUTED_TABLE_MARKER, 'Operation: sum of column "units"', "Filter: none (all rows)", "Rows: all 3 rows", `Result: ${result}`],
  detail: ["Matching rows (2 of 3 rows):", "row,region,units", "2,新加坡,10", "3,新加坡,20"],
  scannedRows: 3,
})
const hit = (chunk: string, entry: string, currentVersionId = `ver-${entry}`): ChunkHit =>
  ({ chunk_id: chunk, entry_id: entry, version_id: `ver-${entry}`, title: `${entry}.csv`, context: { currentVersionId } } as unknown as ChunkHit)
const tables = (...list: readonly TableAggregateAlternative[]) => ({ aggregates: new Map(list.map((table, index) => [`table-${String(index)}`, table])) })

test("when none of the table's chunks survive the final check, no aggregate is given or attached to another item", () => {
  const other = hit("chk-doc", "ent-doc")
  expect(computedTableOptions([other], tables({ chunkIds: ["chk-a-1", "chk-a-2"], aggregate: aggregate("30") }))).toEqual([])
  expect(computedTableOptions([], tables({ chunkIds: ["chk-a-1"], aggregate: aggregate("30") }))).toEqual([])
})

test("when the first chunk is gone and the second remains, the aggregate follows the remaining chunk with the table's entry and version", () => {
  const second = hit("chk-a-2", "ent-a")
  const options = computedTableOptions([hit("chk-doc", "ent-doc"), second], tables({ chunkIds: ["chk-a-1", "chk-a-2"], aggregate: aggregate("30") }))
  expect(options).toHaveLength(1)
  expect(options[0]?.hit).toBe(second)
  expect(options[0]?.brief.split("\n")).toEqual(aggregate("30").summary)
  expect(options[0]?.full.split("\n")).toEqual([...aggregate("30").summary, ...aggregate("30").detail])
})

test("with two tables present, each aggregate states that it covers only its own table; with one gone, the other does not", () => {
  const both = tables({ chunkIds: ["chk-a-1"], aggregate: aggregate("30") }, { chunkIds: ["chk-b-1"], aggregate: aggregate("7") })
  const options = computedTableOptions([hit("chk-b-1", "ent-b"), hit("chk-a-1", "ent-a")], both)
  expect(options.map((option) => option.hit.entry_id)).toEqual(["ent-a", "ent-b"])
  for (const option of options) {
    expect(option.brief.split("\n")[1]).toBe("Scope: this table only. 2 tables matched this question, each computed separately; they are not added together.")
    expect(option.full.split("\n")[1]).toBe(option.brief.split("\n")[1])
  }
  const one = computedTableOptions([hit("chk-b-1", "ent-b")], both)
  expect(one.map((option) => option.hit.entry_id)).toEqual(["ent-b"])
  expect(one[0]?.brief).not.toContain("Scope:")
  expect(one[0]?.brief).toContain("Result: 7")
})

test("no aggregate is computed for a hit on an old version of a table", () => {
  const stale = hit("chk-a-1", "ent-a", "ver-ent-a-newer")
  expect(computedTableOptions([stale], tables({ chunkIds: ["chk-a-1"], aggregate: aggregate("30") }))).toEqual([])
  // Both the old and the current version are hit: only the current version gets an aggregate, and it does not mention
  // two tables.
  const both = tables({ chunkIds: ["chk-a-1"], aggregate: aggregate("30") }, { chunkIds: ["chk-b-1"], aggregate: aggregate("7") })
  const options = computedTableOptions([stale, hit("chk-b-1", "ent-b")], both)
  expect(options.map((option) => option.hit.entry_id)).toEqual(["ent-b"])
  expect(options[0]?.brief).not.toContain("Scope:")
})
