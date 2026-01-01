import type { Queryable } from "@mirabase/database"

/**
 * Knowledge layer settings per Space (`knowledge_settings`, migration 0144). No row means the defaults below. Only the
 * Space owner with `knowledge:manage` may change them; the command that checks this belongs to the route that will
 * expose it (not part of phase 2a), so this module only reads and writes the row.
 *
 * `topics` defaults to `on`: topic naming on for every Space, one small call per topic, inside
 * every cost gate. The later steps default to `off`. The deployment switch (`MIRABASE_KNOWLEDGE_TOPICS`) still has to
 * be on for anything to run.
 */

export type KnowledgeTopicsMode = "off" | "on"
export type KnowledgeConceptsMode = "off" | "shadow" | "on"
export type KnowledgeConflictsMode = "off" | "shadow" | "propose"

/** Tokens of model calls per Space per UTC day when the row sets none. An estimate. */
export const DEFAULT_KNOWLEDGE_DAILY_TOKEN_CAP = 200_000

export type KnowledgeSettings = {
  readonly topics: KnowledgeTopicsMode
  readonly concepts: KnowledgeConceptsMode
  readonly conflicts: KnowledgeConflictsMode
  readonly dailyTokenCap: number
}

export const DEFAULT_KNOWLEDGE_SETTINGS: KnowledgeSettings = {
  topics: "on",
  concepts: "off",
  conflicts: "off",
  dailyTokenCap: DEFAULT_KNOWLEDGE_DAILY_TOKEN_CAP,
}

/** SQL for whether topics are on for a Space; `tenant` and `space` must be constants from the call site. */
export function topicsOnSql(tenant: string, space: string): string {
  return `NOT EXISTS (SELECT 1 FROM knowledge_settings AS ks
                       WHERE ks.tenant = ${tenant} AND ks.space_id = ${space} AND ks.topics = 'off')`
}

export async function readKnowledgeSettings(db: Queryable, input: { readonly tenantId: string; readonly spaceId: string }): Promise<KnowledgeSettings> {
  const row = (await db.query<{ topics: KnowledgeTopicsMode; concepts: KnowledgeConceptsMode; conflicts: KnowledgeConflictsMode; daily_token_cap: number | null }>(
    "SELECT topics, concepts, conflicts, daily_token_cap FROM knowledge_settings WHERE tenant = $1 AND space_id = $2",
    [input.tenantId, input.spaceId],
  )).rows[0]
  if (row === undefined) return DEFAULT_KNOWLEDGE_SETTINGS
  return {
    topics: row.topics, concepts: row.concepts, conflicts: row.conflicts,
    dailyTokenCap: row.daily_token_cap ?? DEFAULT_KNOWLEDGE_DAILY_TOKEN_CAP,
  }
}

/** Upserts the given fields; the caller has checked owner and capability and holds the Space lock. */
export async function writeKnowledgeSettings(db: Queryable, input: {
  readonly tenantId: string
  readonly spaceId: string
  readonly updatedBy: string
  readonly topics?: KnowledgeTopicsMode
  readonly dailyTokenCap?: number | null
}): Promise<void> {
  await db.query(
    `INSERT INTO knowledge_settings (tenant, space_id, topics, daily_token_cap, updated_by)
     VALUES ($1, $2, COALESCE($3, 'on'), $4, $5)
     ON CONFLICT (tenant, space_id) DO UPDATE
        SET topics = COALESCE($3, knowledge_settings.topics),
            daily_token_cap = CASE WHEN $6 THEN $4 ELSE knowledge_settings.daily_token_cap END,
            updated_by = $5, updated_at = now()`,
    [input.tenantId, input.spaceId, input.topics ?? null, input.dailyTokenCap ?? null, input.updatedBy, input.dailyTokenCap !== undefined],
  )
}
