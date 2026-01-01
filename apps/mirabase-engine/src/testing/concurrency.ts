/**
 * Test fixtures for real concurrency over several connections.
 *
 * The serialization gate in `createDb` is per `Db`, so statements on one `Db` always queue; only two `Db` instances on
 * the same data run concurrently. `pg-test-db.ts` hashes `dataDir` into a stable schema name, so a second `openDb` on
 * the same path sees the same tables. Such a schema is `persistent` and is not dropped on `close`; clean up with
 * `dispose`.
 *
 * Never sleep and hope the other side has reached the interleaving point. Block one connection on a lock, then poll
 * `pg_stat_activity` until it is really waiting; a timeout fails the test.
 *
 * Poll on a connection with no open transaction: `pg_stat_activity` backend state is snapshotted once per transaction,
 * so a polling transaction would read the same stale data forever.
 */

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import type { Db } from "@mirabase/database"
import { openDb } from "../db/db.js"
import { openUnscopedTestDb } from "./pg-test-db.js"

const POLL_INTERVAL_MS = 5
const POLL_TIMEOUT_MS = 15_000

export type SharedSchema = {
  /** Pass to `createEngine({ dataDir })` so several engines use the same data. */
  readonly dataDir: string
  /** Opens another connection to the same data. Each has its own serialization gate, so they run concurrently. */
  readonly open: () => Promise<Db>
  /**
   * Opens a connection that is not bound to a tenant scope, for fixtures that hold locks manually with `exec('BEGIN')`.
   * On a scoped connection every top-level statement is wrapped in an implicit transaction to send `SET LOCAL`, and its
   * `COMMIT` would also commit the fixture's open transaction and release the locks early.
   *
   * The fixture must issue `SET LOCAL mirabase.tenant = '*'` inside its `BEGIN`; otherwise RLS hides every row and
   * `SELECT … FOR UPDATE` locks nothing.
   */
  readonly openUnscoped: () => Promise<Db>
  readonly track: (db: Db) => void
  readonly dispose: () => Promise<void>
}

export async function openSharedSchema(): Promise<SharedSchema> {
  const dataDir = mkdtempSync(join(tmpdir(), "mirabase-race-"))
  const opened: Db[] = []
  const track = (db: Db): void => {
    opened.push(db)
  }
  const open = async (): Promise<Db> => {
    const db = await openDb(dataDir)
    track(db)
    return db
  }
  const openUnscoped = async (): Promise<Db> => {
    const db = await openUnscopedTestDb(dataDir)
    track(db)
    return db
  }
  // Open one connection first so migrations run once here. Later connections must not run `runMigrations` concurrently:
  // that race would mask the one under test.
  await open()
  return {
    dataDir,
    open,
    openUnscoped,
    track,
    dispose: async () => {
      // Close all connections but the last first, since they hold table locks that would block the DROP, then drop the
      // schema with the last one.
      const last = opened.pop()
      await Promise.all(opened.map((db) => db.close()))
      opened.length = 0
      if (last !== undefined) {
        const schema = await last.query<{ readonly current_schema: string }>("SELECT current_schema()")
        const name = schema.rows[0]?.current_schema
        if (name !== undefined) await last.exec(`DROP SCHEMA "${name.replaceAll('"', '""')}" CASCADE`)
        await last.close()
      }
      rmSync(dataDir, { recursive: true, force: true })
    },
  }
}

export async function backendPidOf(db: Db): Promise<number> {
  const result = await db.query<{ readonly pid: number }>("SELECT pg_backend_pid() AS pid")
  const pid = result.rows[0]?.pid
  if (pid === undefined) throw new Error("pg_backend_pid() returned no row")
  return pid
}

/**
 * Returns which of the given pids are waiting on a lock.
 *
 * Only `wait_event_type = 'Lock'` is checked. It covers row locks, table locks and advisory locks, so a test does not
 * depend on which kind of lock the code under test takes.
 */
export async function lockWaitingPids(poller: Db, pids: readonly number[]): Promise<readonly number[]> {
  const result = await poller.query<{ readonly pid: number }>(
    `SELECT pid FROM pg_stat_activity
      WHERE pid = ANY($1::int[]) AND wait_event_type = 'Lock'`,
    [pids],
  )
  return result.rows.map((row) => row.pid)
}

/** Polls until the predicate holds. Fails with `label` on timeout and never continues silently. */
export async function waitUntil(label: string, predicate: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + POLL_TIMEOUT_MS
  for (;;) {
    if (await predicate()) return
    if (Date.now() > deadline) throw new Error(`timed out waiting for: ${label}`)
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS))
  }
}

export type Latch = {
  readonly wait: Promise<void>
  readonly release: () => void
}

/**
 * A latch for interleaving points in application code rather than on a database lock, for example an injected adapter
 * that pauses a request. The callee signals directly, which is more exact than holding a lock and polling
 * `pg_stat_activity`. As with polling, never rely on sleeping.
 */
export function createLatch(): Latch {
  let release = (): void => undefined
  const wait = new Promise<void>((resolve) => {
    release = resolve
  })
  return { wait, release }
}

/** Exposes whether a promise has settled as a pollable boolean, for conditions such as "either blocked or finished". */
export function trackSettled<T>(promise: Promise<T>): { readonly settled: () => boolean; readonly promise: Promise<T> } {
  let done = false
  const tracked = promise.finally(() => {
    done = true
  })
  // Attach a rejection handler first so a rejection before the assertion is not reported as unhandled.
  tracked.catch(() => undefined)
  return { settled: () => done, promise: tracked }
}
