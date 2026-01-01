import { expect, test } from "vitest"

import { inBatches, rowsPerStatement, valuesTuple } from "./sql-batch.js"

// An empty input must yield no batch: a multi-row INSERT built from an empty batch is `VALUES ` and a syntax error.
test("inBatches yields nothing for an empty input", () => {
  expect([...inBatches([], 10)]).toEqual([])
})

test("inBatches keeps everything in one batch when it fits", () => {
  expect([...inBatches([1, 2, 3], 10)]).toEqual([[1, 2, 3]])
})

test("inBatches does not emit a trailing empty batch on an exact multiple", () => {
  expect([...inBatches([1, 2, 3, 4, 5], 5)]).toEqual([[1, 2, 3, 4, 5]])
  expect([...inBatches([1, 2, 3, 4], 2)]).toEqual([
    [1, 2],
    [3, 4],
  ])
})

test("inBatches splits without losing or duplicating rows", () => {
  const rows = Array.from({ length: 47 }, (_, index) => index)
  const batches = [...inBatches(rows, 10)]
  expect(batches).toHaveLength(5)
  expect(batches.at(-1)).toEqual([40, 41, 42, 43, 44, 45, 46])
  expect(batches.flat()).toEqual(rows)
})

test("inBatches handles a batch size of one", () => {
  expect([...inBatches([1, 2, 3], 1)]).toEqual([[1], [2], [3]])
})

// A batch size of 0 would stop `inBatches` from advancing and loop forever.
test("rowsPerStatement never returns a non-positive batch size", () => {
  expect(rowsPerStatement(1)).toBeGreaterThan(0)
  expect(rowsPerStatement(60_000)).toBe(1)
  expect(rowsPerStatement(1_000_000)).toBe(1)
})

test("rowsPerStatement stays under the bind parameter ceiling", () => {
  for (const columns of [1, 3, 5, 7, 12, 40, 999]) {
    expect(rowsPerStatement(columns) * columns).toBeLessThanOrEqual(65_535)
  }
})

// Artifacts have 12 columns and two rows per chunk, so `MAX_INDEX_CHUNKS` chunks really do span batches.
test("artifact writes actually cross a batch boundary at the chunk ceiling", () => {
  const perStatement = rowsPerStatement(12)
  const rowsAtCeiling = 5_000 * 2
  expect(rowsAtCeiling).toBeGreaterThan(perStatement)
  expect([...inBatches(Array.from({ length: rowsAtCeiling }, (_, i) => i), perStatement)].flat()).toHaveLength(
    rowsAtCeiling,
  )
})

test("valuesTuple numbers placeholders from the running parameter offset", () => {
  expect(valuesTuple(0, 3)).toBe("($1, $2, $3)")
  expect(valuesTuple(3, 3)).toBe("($4, $5, $6)")
  expect(valuesTuple(12, 2)).toBe("($13, $14)")
})

// Misaligned placeholders raise no error; they write values into the wrong columns.
test("valuesTuple placeholders stay contiguous across a whole batch", () => {
  const columns = 4
  const numbers = Array.from({ length: 6 }, (_, row) => valuesTuple(row * columns, columns))
    .join(", ")
    .match(/\$(\d+)/g)
    ?.map((slot) => Number(slot.slice(1)))
  expect(numbers).toEqual(Array.from({ length: 24 }, (_, index) => index + 1))
})

// The bind parameter count in the PostgreSQL protocol is a signed Int16. Past 32767 it goes negative and pg-protocol
// throws `RangeError: Invalid array length`, which rolls back the whole index transaction and leaves a long document
// permanently unindexed.
const INT16_MAX = 32767

test("rowsPerStatement keeps every statement under the signed Int16 parameter ceiling", () => {
  for (let columns = 1; columns <= 64; columns += 1) {
    const rows = rowsPerStatement(columns)
    expect(rows).toBeGreaterThanOrEqual(1)
    expect(rows * columns).toBeLessThanOrEqual(INT16_MAX)
  }
})

// The shape that triggers it: 7 chunk columns at the index limit of chunks.
test("a max-length document splits into statements that each stay under the ceiling", () => {
  const CHUNK_COLUMNS = 7
  const MAX_INDEX_CHUNKS = 5000
  const perStatement = rowsPerStatement(CHUNK_COLUMNS)
  const batches = [...inBatches(Array.from({ length: MAX_INDEX_CHUNKS }, (_, i) => i), perStatement)]

  expect(batches.length).toBeGreaterThan(1)
  for (const batch of batches) expect(batch.length * CHUNK_COLUMNS).toBeLessThanOrEqual(INT16_MAX)
  expect(batches.flat()).toHaveLength(MAX_INDEX_CHUNKS)
})
