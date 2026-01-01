// Batching helpers for multi-row INSERT. The bind parameter limit is the only constraint, so the rule lives here and
// not at each call site.

// The bind parameter count in the PostgreSQL protocol is a signed Int16, so the real limit is 32767, not 65535. Past it
// the count goes negative and pg-protocol throws `RangeError: Invalid array length`. Larger batches sometimes pass
// through a different parsing path; do not rely on that.
//
// 32_000 leaves headroom for added columns.
const MAX_BIND_PARAMS = 32_000

/** Returns the maximum number of rows one statement can hold for the given number of bind parameters per row. */
export function rowsPerStatement(columnsPerRow: number): number {
  return Math.max(1, Math.floor(MAX_BIND_PARAMS / columnsPerRow))
}

/** Splits rows into batches of at most `size`. An empty input yields no batch. */
export function* inBatches<T>(rows: readonly T[], size: number): Generator<readonly T[]> {
  for (let start = 0; start < rows.length; start += size) {
    yield rows.slice(start, start + size)
  }
}

/**
 * Builds a placeholder tuple such as `($1, $2, $3)`. `offset` is the number of parameters accumulated before this row.
 */
export function valuesTuple(offset: number, columnsPerRow: number): string {
  const slots = Array.from({ length: columnsPerRow }, (_, index) => `$${offset + index + 1}`)
  return `(${slots.join(", ")})`
}
