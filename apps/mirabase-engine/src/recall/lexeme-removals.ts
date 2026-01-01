import { runAcrossAllTenants, type Db } from "@mirabase/database"

/**
 * Decides when a Space with rows deleted from the side table may use the index again (migration 0128).
 *
 * After a row is deleted from `chunk_lexemes` (trash, supersession, a new published version, reindexing, a Space move),
 * its GIN posting stays until vacuum. Until then reading that key visits every dead heap row, so page reads reveal
 * whether deleted content contained a term and how often. The deleting statement therefore marks the Space dirty in
 * `chunk_lexeme_removals` (one row per Space, set by a statement-level trigger on `chunk_lexemes`), and a marked Space
 * is searched by the statement that does not read the side table. This module removes a mark only when the dead rows it
 * stands for are gone from the index. A round holds a cross-process single-flight lock (session-level advisory lock),
 * so one process runs at a time. The lock and the vacuum use a direct session (`MIRABASE_JOB_NOTIFY_DATABASE_URL`, not
 * a runtime URL that may point at a transaction pooler); without it the round does not run, see `jobs/worker-pool.ts`.
 * Each round:
 *
 * 1. Claim (one transaction): dirty marks become clean with no floor. A later delete marks them dirty again.
 * 2. Record the floor (another transaction, started after step 1 commits, READ COMMITTED): lock the clean marks without
 *    a floor with `FOR UPDATE`, then write the next transaction id (`pg_snapshot_xmax`, xid8) using the snapshot of the
 *    following statement. Every delete a mark stands for then has a smaller transaction id: deletes committed before
 *    step 1 trivially; a delete that is re-marking the row holds its lock until commit, and the floor snapshot is taken
 *    after that; a delete that saw the mark dirty and left it alone (only under READ COMMITTED) took its snapshot
 *    before step 1 committed. Do not lock the rows and compute the floor in one statement: `UPDATE … SET floor =
 *    pg_snapshot_xmax(…)` computes the floor from the snapshot taken when the statement started, even after waiting for
 *    the row lock, so the floor can precede a delete. A floor is written once, when the mark is first read this way,
 *    and kept across rounds.
 * 3. Vacuum: run `VACUUM (VERBOSE) chunk_lexemes` after step 2 and read the removable cutoff from its report. Vacuums
 *    run by other sessions or by autovacuum do not count: the runtime role cannot see when they started or how far they
 *    got.
 * 4. Clear: delete the marks that had a floor before the vacuum started, whose floor is not above the removable cutoff,
 *    and that were not marked dirty again. Transactions below the floor ended before the vacuum started, so the rows
 *    they deleted were removable; the table has `vacuum_index_cleanup = on`, so the index was cleaned too. Nothing is
 *    cleared when the report says dead rows were skipped for lack of a page cleanup lock, the index was bypassed
 *    (including the wraparound failsafe), or the report cannot be parsed.
 *
 * The floor is stored instead of being checked against an immediate vacuum because the removable cutoff is held back by
 * the snapshot of any running statement. By the next round (at least `minGap` later) the statements that were running
 * when the mark was first read have ended. A mark therefore usually takes two rounds to clear.
 *
 * A Space with deletes between every round stays dirty and keeps using the original statement, which is correct: it
 * always has unvacuumed dead rows.
 *
 * Without the privilege to vacuum (PostgreSQL before 17 has no MAINTAIN, or the runtime role lacks MAINTAIN on this
 * table) the round never runs (`lexemeVacuumCapability`, checked once at worker start). Marks stay and those Spaces
 * keep the original statement, which is slower but neither misses results nor leaks.
 */
export type VacuumReport = {
  /**
   * Smallest removable cutoff of this vacuum (the table and its TOAST table); undefined when it cannot be read or the
   * report is unusable.
   */
  readonly cutoff: bigint | undefined
  /** Dead rows were left because a page cleanup lock could not be taken. */
  readonly missed: boolean
}

const EPOCH = 1n << 32n
/** Start of a table's section in the report: `finished vacuuming "db.schema.table": index scans: N`. */
const FINISHED = /^finished vacuuming "([^"]*)": index scans: \d+/u

/**
 * Parses the report of `VACUUM (VERBOSE) chunk_lexemes` (PostgreSQL 17 format). `ceiling` is the 64-bit next
 * transaction id read after the vacuum; the report holds only the low 32 bits of the cutoff, and `ceiling` supplies the
 * high bits (the cutoff never exceeds it).
 *
 * A report is accepted only when it has the section for `chunk_lexemes` itself (`finished vacuuming "….chunk_lexemes"`)
 * with a removable cutoff and an "index scan needed / not needed" line, and no message contains `bypass` (`index scan
 * bypassed`, or the wraparound failsafe's `bypassing nonessential maintenance`): a bypassed vacuum leaves dead rows in
 * the index. A report with only the TOAST section (the table itself was skipped, for example for lack of privilege) is
 * unreadable. The cutoff is the smaller of the table's and the TOAST table's.
 */
export function parseVacuumReport(messages: readonly string[], ceiling: bigint): VacuumReport {
  let cutoff: bigint | undefined
  let missed = false
  let tableSeen = false
  for (const message of messages) {
    if (/bypass/iu.test(message)) return { cutoff: undefined, missed }
    if (/tuples missed: [1-9]/u.test(message)) missed = true
    const block = FINISHED.exec(message)
    if (block === null) continue
    const name = block[1] ?? ""
    const isTable = name.endsWith(".chunk_lexemes")
    if (!isTable && !/\.pg_toast\.pg_toast_\d+$/u.test(name)) continue
    const removable = /^removable cutoff: (\d+)/mu.exec(message)
    if (removable === null) return { cutoff: undefined, missed }
    if (isTable) {
      if (!/^index scan (not )?needed: /mu.test(message)) return { cutoff: undefined, missed }
      tableSeen = true
    }
    let full = (ceiling / EPOCH) * EPOCH + BigInt(removable[1] ?? "0")
    if (full > ceiling) full -= EPOCH
    if (full < 0n) return { cutoff: undefined, missed }
    cutoff = cutoff === undefined || full < cutoff ? full : cutoff
  }
  return { cutoff: tableSeen ? cutoff : undefined, missed }
}

export type RemovalSettleRound = {
  /** Marks at the start of the round, dirty or with a floor. With 0 nothing is done and no vacuum runs. */
  readonly marks: number
  /** Marks cleared this round. */
  readonly cleared: number
  /** Duration of this round's vacuum in milliseconds; absent when no vacuum ran. */
  readonly vacuumMs?: number
  /**
   * Why marks were kept: `older_snapshot` (the removable cutoff has not passed their floor yet; it usually does next
   * round), `missed_tuples`, `unreadable_report` (including a report with a bypassed index), `rewritten` (rows were
   * deleted after the floor was recorded and the mark is dirty again), `busy` (another process is running a round, so
   * this one did not run).
   */
  readonly kept?: "older_snapshot" | "missed_tuples" | "unreadable_report" | "rewritten" | "busy"
}

type FlooredMark = { readonly tenant: string; readonly scope: string; readonly floor: string }

/** The dedicated connection a round needs (`openLexemeMaintenanceSession` in `db/db-pg.ts` in production). */
export type LexemeMaintenance = {
  /**
   * Takes the round's single-flight lock (session-level advisory lock, cross-process). Returns false when another
   * process is running a round; this round then does not run.
   */
  readonly tryLock: () => Promise<boolean>
  /** Releases the single-flight lock, at the end of a round and on error. */
  readonly unlock: () => Promise<void>
  /**
   * Runs `VACUUM (VERBOSE) chunk_lexemes` and returns every server message (text plus detail). Cannot run inside a
   * transaction.
   */
  readonly vacuum: () => Promise<readonly string[]>
}

/**
 * Runs one round (the four steps in the file header) while holding the `maintenance` single-flight lock: if two
 * processes claimed and recorded floors concurrently, one could record a floor older than a delete for a mark the other
 * had claimed. The floor step locks the marks with `FOR UPDATE` in its own transaction and then computes the floor from
 * the next statement's snapshot, so deletes committed while waiting for the row locks precede that snapshot. Each step
 * is a separate transaction on `db`, so the snapshot of step 2 is later than the commit of step 1.
 */
export async function settleLexemeRemovals(db: Pick<Db, "query" | "transaction">, maintenance: LexemeMaintenance): Promise<RemovalSettleRound> {
  return runAcrossAllTenants("lexeme-removals", async () => {
    const total = Number((await db.query<{ readonly n: number }>("SELECT count(*)::int AS n FROM chunk_lexeme_removals")).rows[0]?.n ?? 0)
    if (total === 0) return { marks: 0, cleared: 0 }
    if (!await maintenance.tryLock()) return { marks: total, cleared: 0, kept: "busy" }
    try {
      return await lockedRound(db, maintenance, total)
    } finally {
      await maintenance.unlock()
    }
  })
}

async function lockedRound(db: Pick<Db, "query" | "transaction">, maintenance: LexemeMaintenance, total: number): Promise<RemovalSettleRound> {
  // 1. Claim: dirty marks become clean with no floor.
  await db.query("UPDATE chunk_lexeme_removals SET dirty = FALSE, floor = NULL WHERE dirty")
  // 2. Record the floor in a new transaction (READ COMMITTED: a new snapshot per statement). Lock the clean marks
  //    without a floor first, which waits for deletes that are re-marking them to commit; only the next statement takes
  //    the snapshot for the floor, so the floor is after every committed delete.
  await db.transaction(async (tx) => {
    const isolation = (await tx.query<{ readonly level: string }>("SELECT current_setting('transaction_isolation') AS level")).rows[0]?.level
    if (isolation !== "read committed") throw new Error(`lexeme removal floors need READ COMMITTED, got ${String(isolation)}`)
    const locked = (await tx.query<{ readonly tenant: string; readonly scope: string }>(
      `SELECT m.tenant, m.scope FROM chunk_lexeme_removals AS m
        WHERE NOT m.dirty AND m.floor IS NULL
        ORDER BY m.tenant, m.scope
        FOR UPDATE`)).rows
    if (locked.length === 0) return
    await tx.query(
      `UPDATE chunk_lexeme_removals AS m SET floor = pg_snapshot_xmax(pg_current_snapshot())
         FROM unnest($1::text[], $2::text[]) AS k(tenant, scope)
        WHERE m.tenant = k.tenant AND m.scope = k.scope AND NOT m.dirty AND m.floor IS NULL`,
      [locked.map((mark) => mark.tenant), locked.map((mark) => mark.scope)])
  })
  const floored = (await db.query<FlooredMark>(
    "SELECT m.tenant, m.scope, m.floor::text AS floor FROM chunk_lexeme_removals AS m WHERE NOT m.dirty AND m.floor IS NOT NULL")).rows
  if (floored.length === 0) return { marks: total, cleared: 0, kept: "rewritten" }
  // 3. Vacuum: starts only after the floors above are written.
  const started = Date.now()
  const messages = await maintenance.vacuum()
  const vacuumMs = Date.now() - started
  const ceiling = BigInt((await db.query<{ readonly next: string }>("SELECT pg_snapshot_xmax(pg_current_snapshot())::text AS next")).rows[0]?.next ?? "0")
  const report = parseVacuumReport(messages, ceiling)
  if (report.cutoff === undefined) return { marks: total, cleared: 0, vacuumMs, kept: "unreadable_report" }
  if (report.missed) return { marks: total, cleared: 0, vacuumMs, kept: "missed_tuples" }
  // 4. Clear: marks read before the vacuum whose floor is unchanged, that are not dirty again, and whose floor is not
  //    above the removable cutoff. This statement competes with the dirty-marking of deletes for the same row: if the
  //    delete takes the row lock first, READ COMMITTED re-evaluates against the latest row version and a dirty mark is
  //    not deleted.
  const seen = [floored.map((mark) => mark.tenant), floored.map((mark) => mark.scope), floored.map((mark) => mark.floor)]
  const cleared = await db.query<{ readonly scope: string }>(
    `DELETE FROM chunk_lexeme_removals AS m
      USING unnest($1::text[], $2::text[], $3::xid8[]) AS seen(tenant, scope, floor)
      WHERE m.tenant = seen.tenant AND m.scope = seen.scope AND m.floor = seen.floor
        AND NOT m.dirty AND m.floor <= $4::text::xid8
      RETURNING m.scope`,
    [...seen, report.cutoff.toString()])
  const done = cleared.rows.length
  if (done === total) return { marks: total, cleared: done, vacuumMs }
  // Why marks were kept: those still waiting unchanged (same floor, not dirty) have a floor the cutoff has not passed;
  // the others had rows deleted during this round.
  const waiting = Number((await db.query<{ readonly n: number }>(
    `SELECT count(*)::int AS n FROM chunk_lexeme_removals AS m
       JOIN unnest($1::text[], $2::text[], $3::xid8[]) AS seen(tenant, scope, floor)
         ON m.tenant = seen.tenant AND m.scope = seen.scope AND m.floor = seen.floor AND NOT m.dirty`, seen)).rows[0]?.n ?? 0)
  return { marks: total, cleared: done, vacuumMs, kept: waiting > 0 ? "older_snapshot" : "rewritten" }
}

/**
 * Whether the runtime role can vacuum `chunk_lexemes`: returns undefined when it can, otherwise the reason. PostgreSQL
 * before 17 has no MAINTAIN table privilege, so in a two-role deployment the runtime role cannot vacuum (`VACUUM` only
 * warns and skips, and the report has no section for the table). From 17 on it needs MAINTAIN on this table (the owner
 * and superusers have it). Checked once at worker start; without it the vacuum round does not run.
 */
export async function lexemeVacuumCapability(db: Pick<Db, "query">): Promise<"server_version_below_17" | "maintain_privilege_missing" | undefined> {
  const row = (await runAcrossAllTenants("lexeme-vacuum-capability", () => db.query<{ readonly version: number; readonly maintain: boolean | null }>(
    `SELECT current_setting('server_version_num')::int AS version,
            CASE WHEN current_setting('server_version_num')::int >= 170000
                 THEN has_table_privilege(to_regclass('chunk_lexemes'), 'MAINTAIN') END AS maintain`))).rows[0]
  if (row === undefined || row.version < 170_000) return "server_version_below_17"
  return row.maintain === true ? undefined : "maintain_privilege_missing"
}
