import type { Queryable } from "@mirabase/database"

/**
 * PostgreSQL interprets entry times on both sides.
 *
 * `CandidateFilter.entryTimeFrom/To` is free text (`z.string()`), and `compileCandidateFilter` hands it unchanged to
 * PostgreSQL for comparison with `timestamptz`. Parsing the same string in JS for the Qdrant filter would diverge on
 * bare dates, timestamps without a time zone and expressions such as `now() - interval`. The candidate layer and the
 * authoritative path would then filter by different windows and recall would silently lose results. The payload side
 * (`SearchProjectionFilterPayload.entryTime`) is also PostgreSQL output, `COALESCE(occurred_at, created_at)::text`,
 * whose format depends on `DateStyle`.
 *
 * Times are converted to integer microseconds instead of compared as strings: the time zone offset in PostgreSQL output
 * varies with `DateStyle` and `TimeZone`, so lexical order is not time order. `timestamptz` has microsecond resolution,
 * so the comparison is exact.
 *
 * Cost: one extra query per apply on the write path, and one on the read path only when a time window is given.
 */
/**
 * Saturation bound: `Number.MAX_SAFE_INTEGER` microseconds, about the year 2255.
 *
 * Values are clamped instead of rejected. `timestamptz` allows `infinity`, `-infinity` and years up to 294276, and
 * `occurred_at` is free text, so `"infinity"` is valid user input. Without the clamp, `::bigint` fails inside the fence
 * transaction, the projection job fails on every retry, and reconciliation keeps scheduling a repair that cannot
 * succeed.
 *
 * Clamping can only widen a match: values in the saturated range collapse to one number, so a comparison can turn from
 * no match into match, never the reverse. The authoritative path rechecks with the real `timestamptz`.
 */
const MICROS_BOUND = String(Number.MAX_SAFE_INTEGER)

export async function resolveEntryTimeMicros(
  db: Queryable,
  texts: readonly string[],
): Promise<ReadonlyMap<string, number>> {
  const distinct = [...new Set(texts)]
  if (distinct.length === 0) return new Map()
  const result = await db.query<{ readonly source: string; readonly micros: string }>(
    // `::text` instead of letting the driver parse a bigint: drivers differ on int8, and a 16-digit value is where
    // precision is silently lost.
    `SELECT t AS source,
            GREATEST(-${MICROS_BOUND}::numeric,
              LEAST(${MICROS_BOUND}::numeric, EXTRACT(EPOCH FROM t::timestamptz) * 1000000)
            )::bigint::text AS micros
       FROM unnest($1::text[]) AS t`,
    [distinct],
  )
  const micros = new Map<string, number>()
  for (const row of result.rows) {
    const value = Number(row.micros)
    // After the clamp, an out-of-range value can only come from a broken query, not from user input.
    if (!Number.isSafeInteger(value)) {
      throw new RangeError(`entry time ${row.source} converts to ${row.micros} microseconds, outside the safe integer range`)
    }
    micros.set(row.source, value)
  }
  for (const text of distinct) {
    // A value PostgreSQL cannot parse makes the query above throw. A missing value here means the unnest rows do not
    // match the input, which is a bug and must not be treated as a point without a time.
    if (!micros.has(text)) throw new TypeError(`entry time ${text} has no converted value`)
  }
  return micros
}
