import pg from "pg"

/**
 * Counts database round trips in a test.
 *
 * Every `Client.query` call is one message exchange with PostgreSQL. The recorder wraps the driver's
 * `Client.prototype.query`, so it sees every connection of every pool in this process; use it around one request at a
 * time, with no worker running. The speed investigation of 2026-11-18 counted round trips the same way, on a running
 * server.
 *
 * Production runs on a connection pool, where a scoped top-level statement is three round trips (`BEGIN; SET LOCAL …`,
 * the statement, `COMMIT`) and a transaction is its statements plus two. The test database is one connection with a
 * session-level scope, where a top-level statement is one round trip. `pooledRoundTrips` converts what a test recorded
 * into what the same request costs on the pool; `round-trips.test.ts` checks that rule against the production driver.
 */
export type RoundTrip = { readonly sql: string }

export type RoundTripRecorder = {
  /** What was sent since the last `take` (or since the start), then forgets it. */
  take(): readonly RoundTrip[]
  /** Puts the driver back. Call it in `afterEach`. */
  stop(): void
}

function textOf(first: unknown): string {
  if (typeof first === "string") return first
  if (typeof first === "object" && first !== null && "text" in first && typeof first.text === "string") return first.text
  return ""
}

export function recordRoundTrips(): RoundTripRecorder {
  const original = pg.Client.prototype.query
  let seen: RoundTrip[] = []
  const recording = function recordingQuery(this: pg.Client, ...args: unknown[]): unknown {
    seen.push({ sql: textOf(args[0]).replace(/\s+/gu, " ").trim() })
    return Reflect.apply(original, this, args)
  }
  Object.defineProperty(pg.Client.prototype, "query", { value: recording, configurable: true, writable: true })
  return {
    take() {
      const taken = seen
      seen = []
      return taken
    },
    stop() {
      Object.defineProperty(pg.Client.prototype, "query", { value: original, configurable: true, writable: true })
    },
  }
}

/** The statements among the round trips: everything except opening and closing a transaction. */
export function statementsOf(trips: readonly RoundTrip[]): readonly string[] {
  return trips.map((trip) => trip.sql).filter((sql) => !/^(?:BEGIN|COMMIT|ROLLBACK)\b/u.test(sql))
}

/**
 * What the recorded work costs on the production connection pool: three round trips for each scoped top-level
 * statement, and for a transaction its statements plus two. Session-scope switches (`SET mirabase.tenant = …`) exist
 * only on the single test connection and are not counted. Every statement of a request runs under a tenant scope (or
 * the all-tenants scope of the key and principal lookups), which is what makes a top-level statement three.
 */
export function pooledRoundTrips(trips: readonly RoundTrip[]): number {
  let total = 0
  let inTransaction = false
  for (const { sql } of trips) {
    if (/^SET mirabase\.tenant\b/u.test(sql)) continue
    if (/^BEGIN\b/u.test(sql)) {
      inTransaction = true
      total += 1
    } else if (/^(?:COMMIT|ROLLBACK)\b/u.test(sql)) {
      inTransaction = false
      total += 1
    } else {
      total += inTransaction ? 1 : 3
    }
  }
  return total
}
