import type { Queryable } from "@mirabase/database"

import { planDistillWindows } from "../consolidation/entry-distill-windows.js"
import { developerApiEnabled, developerBillingEnabled, memoryEvidenceEnabled } from "../developer-api/config.js"
import { freePlanTenantSql } from "../jobs/plan-sql.js"
import { AGENT_CONVERSATION_SOURCE_TYPE } from "../entries/source-types.js"
import { developerDistillLimits } from "../ingest/stage-distill.js"

/**
 * `distill_coverage` on `GET /v2/entries/{id}/processing`: present only when memory distillation of the
 * Entry covers just the start of its text, because the plan's window limit (`developerDistillLimits` in `ingest/stage-distill.ts`) is below
 * what the text takes. Computed from the stored text with the same window plan distillation uses, so nothing extra is
 * written at distillation time. Only for an Entry that has been distilled (a ledger row) and whose text distillation
 * reads in windows on this deployment (files and texts; conversation batches with evidence distillation on).
 */
export type DistillCoverage = {
  readonly reason: "window_limit"
  readonly windows_distilled: number
  readonly windows_total: number
  readonly chars_distilled: number
  readonly chars_total: number
}

/**
 * A file or text without message heads is cut into pieces of at least 5,800 characters (`boundedSpans`), so below this
 * many characters per allowed window it cannot need more windows than allowed and its content is not read. Messages of
 * a conversation can be any size, so a conversation's text is always planned.
 */
const SURELY_FITS_CHARS_PER_WINDOW = 3_000

export async function readDistillCoverage(
  db: Queryable,
  env: Readonly<Record<string, string | undefined>>,
  input: { readonly tenant: string; readonly entryId: string; readonly versionId: string },
): Promise<DistillCoverage | undefined> {
  if (!developerApiEnabled(env)) return undefined
  const row = (await db.query<{ readonly chars: number | null; readonly source_type: string; readonly free_tier: boolean }>(
    `SELECT (SELECT char_length(d.content) FROM documents d WHERE d.version_id = $3 ORDER BY d.created_at DESC LIMIT 1) AS chars,
            e.source_type, ${freePlanTenantSql("$1", { prepaidBilling: developerBillingEnabled(env) })} AS free_tier
       FROM entries e
       JOIN entry_distillations ledger ON ledger.tenant = e.tenant AND ledger.entry_id = e.id
      WHERE e.tenant = $1 AND e.id = $2 AND NOT e.memory_exclude`,
    [input.tenant, input.entryId, input.versionId],
  )).rows[0]
  if (row === undefined || row.chars === null) return undefined
  if (row.source_type === AGENT_CONVERSATION_SOURCE_TYPE && !memoryEvidenceEnabled(env)) return undefined
  const free = row.free_tier && env["MIRABASE_DEVELOPER_ROOT_TENANT"]?.trim() !== input.tenant
  const limit = developerDistillLimits(env, free).windows
  const conversation = row.source_type === AGENT_CONVERSATION_SOURCE_TYPE
  if (row.chars <= (conversation ? 0 : limit * SURELY_FITS_CHARS_PER_WINDOW)) return undefined
  const content = (await db.query<{ readonly content: string }>(
    "SELECT content FROM documents WHERE version_id = $1 ORDER BY created_at DESC LIMIT 1",
    [input.versionId],
  )).rows[0]?.content
  if (content === undefined) return undefined
  const windows = planDistillWindows(content, new Date(0).toISOString())
  const last = windows[limit - 1]
  if (windows.length <= limit || last === undefined) return undefined
  return { reason: "window_limit", windows_distilled: limit, windows_total: windows.length, chars_distilled: last.end, chars_total: content.length }
}
