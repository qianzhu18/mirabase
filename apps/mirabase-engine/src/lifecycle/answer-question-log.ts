import { runAcrossAllTenants, type Db, type Queryable } from "@mirabase/database"

import { guardTenantLifecycleWrite, isTenantLifecycleWriteRejected } from "../db/tenant-lifecycle-fence.js"
import { newId } from "../ids.js"

/**
 * Opt-in per-tenant question log for answers (migration 0072).
 *
 * Off by default: no settings row means off. When on, each library answer records who asked, the question text and the
 * final state. Retention is per tenant (1 to 365 days, default 30): every write deletes that tenant's expired rows, and
 * an hourly sweep (`sweepExpiredAnswerQuestions`) covers tenants that no longer ask. Turning the log off deletes all of
 * the tenant's rows.
 *
 * Except for the sweep, every statement filters on `tenant = $1` and runs inside the caller's tenant scope (RLS).
 */
export type AnswerQuestionLogSettings = {
  readonly tenantId: string
  readonly enabled: boolean
  readonly retentionDays: number
  readonly storedQuestions: number
}

export const DEFAULT_QUESTION_LOG_RETENTION_DAYS = 30
const MAX_LOGGED_QUESTION_CHARS = 8_000

export async function readAnswerQuestionLogSettings(db: Queryable, tenantId: string): Promise<AnswerQuestionLogSettings> {
  const result = await db.query<{ readonly enabled: boolean | null; readonly retention_days: number | null; readonly stored: number }>(
    `SELECT s.enabled, s.retention_days,
            (SELECT count(*)::int FROM answer_question_log l WHERE l.tenant = $1) AS stored
       FROM (SELECT 1) AS one
       LEFT JOIN answer_question_log_settings s ON s.tenant = $1`,
    [tenantId],
  )
  const row = result.rows[0]
  return {
    tenantId,
    enabled: row?.enabled ?? false,
    retentionDays: row?.retention_days ?? DEFAULT_QUESTION_LOG_RETENTION_DAYS,
    storedQuestions: row?.stored ?? 0,
  }
}

/**
 * Turns the log on or off. Turning it off deletes the tenant's stored questions in the same transaction. Writing the
 * same value again has no effect.
 */
export async function writeAnswerQuestionLogSettings(
  db: Db,
  tenantId: string,
  settings: { readonly enabled: boolean; readonly retentionDays?: number },
): Promise<AnswerQuestionLogSettings> {
  const retentionDays = settings.retentionDays ?? DEFAULT_QUESTION_LOG_RETENTION_DAYS
  if (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 365) {
    throw new RangeError("retentionDays must be an integer between 1 and 365")
  }
  await db.transaction(async (tx) => {
    await tx.query(
      `INSERT INTO answer_question_log_settings (tenant, enabled, retention_days, updated_at)
       VALUES ($1, $2, $3, now())
       ON CONFLICT (tenant) DO UPDATE SET enabled = $2, retention_days = $3, updated_at = now()`,
      [tenantId, settings.enabled, retentionDays],
    )
    if (!settings.enabled) await tx.query(`DELETE FROM answer_question_log WHERE tenant = $1`, [tenantId])
  })
  return readAnswerQuestionLogSettings(db, tenantId)
}

export type AnswerQuestionRecord = {
  readonly principalId: string
  readonly traceId: string
  readonly question: string
  readonly status: "answered" | "abstained" | "error"
  readonly reason?: string
  readonly historyTurns: number
  readonly scopeFallback: boolean
}

/**
 * Records a question only when the log is on, and deletes the tenant's expired rows at the same time. Returns whether a
 * row was written. Callers treat a failure as a diagnostics failure that does not affect the answer.
 *
 * Race with the switch: the settings row is held with `FOR SHARE` until commit and `enabled` is rechecked in the same
 * `INSERT … SELECT`. A concurrent turn-off either commits first, so nothing is written here, or waits for this commit
 * and then deletes this row along with the rest.
 */
/** Returns at most the first `max` UTF-16 code units without splitting a surrogate pair. */
function headUnits(text: string, max: number): string {
  if (text.length <= max) return text
  const last = text.charCodeAt(max - 1)
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max)
}

export async function recordAnswerQuestion(db: Db, tenantId: string, record: AnswerQuestionRecord): Promise<boolean> {
  const question = headUnits(record.question.trim(), MAX_LOGGED_QUESTION_CHARS)
  if (question === "") return false
  return db.transaction(async (tx) => {
    const settings = await tx.query<{ readonly retention_days: number }>(
      `SELECT retention_days FROM answer_question_log_settings WHERE tenant = $1 AND enabled FOR SHARE`,
      [tenantId],
    )
    const retentionDays = settings.rows[0]?.retention_days
    if (retentionDays === undefined) return false
    await tx.query(
      `DELETE FROM answer_question_log
        WHERE tenant = $1 AND created_at < now() - make_interval(days => $2::int)`,
      [tenantId, retentionDays],
    )
    const inserted = await tx.query<{ readonly id: string }>(
      `INSERT INTO answer_question_log
         (id, tenant, principal_id, trace_id, question, status, reason, history_turns, scope_fallback)
       SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9
         FROM answer_question_log_settings
        WHERE tenant = $2 AND enabled
       RETURNING id`,
      [
        newId("aql"),
        tenantId,
        record.principalId,
        record.traceId,
        question,
        record.status,
        record.reason === undefined ? null : record.reason.slice(0, 64),
        record.historyTurns,
        record.scopeFallback,
      ],
    )
    return inserted.rows.length === 1
  })
}

/**
 * Deletes the questions a tenant should no longer keep: expired rows when the log is on, all rows when it is off or has
 * no settings row. Returns the number of rows deleted. Runs in the caller's transaction and tenant scope.
 */
export async function pruneAnswerQuestionLog(db: Queryable, tenantId: string): Promise<number> {
  const result = await db.query<{ readonly id: string }>(
    `DELETE FROM answer_question_log AS l
      WHERE l.tenant = $1
        AND NOT EXISTS (
          SELECT 1 FROM answer_question_log_settings AS s
           WHERE s.tenant = l.tenant AND s.enabled
             AND l.created_at >= now() - make_interval(days => s.retention_days)
        )
      RETURNING l.id`,
    [tenantId],
  )
  return result.rows.length
}

/**
 * Retention sweep over all tenants. Deleting only on write would keep the questions of tenants that stopped asking
 * forever.
 *
 * Finds the tenants with rows to delete, then uses one transaction per tenant: pass the tenant lifecycle fence first,
 * then delete (the same order as retention in `provider-call-events.ts`, to avoid deadlock with tenant deletion).
 * Tenants being deleted or already deleted are skipped. Returns the number of rows deleted.
 */
export async function sweepExpiredAnswerQuestions(
  db: Db,
  input: { readonly signal?: AbortSignal } = {},
): Promise<number> {
  const tenants = await runAcrossAllTenants("answer-question-log-retention-scan", () =>
    db.query<{ readonly tenant: string }>(
      `SELECT DISTINCT l.tenant
         FROM answer_question_log AS l
         LEFT JOIN answer_question_log_settings AS s ON s.tenant = l.tenant
        WHERE s.enabled IS NOT TRUE
           OR l.created_at < now() - make_interval(days => s.retention_days)`,
    ))
  let deleted = 0
  for (const { tenant } of tenants.rows) {
    if (input.signal?.aborted === true) break
    try {
      deleted += await runAcrossAllTenants("answer-question-log-retention", () =>
        db.transaction(async (tx) => {
          await guardTenantLifecycleWrite(tx, tenant)
          return pruneAnswerQuestionLog(tx, tenant)
        }))
    } catch (error) {
      if (!isTenantLifecycleWriteRejected(error)) throw error
    }
  }
  return deleted
}
