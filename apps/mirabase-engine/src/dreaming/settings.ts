import type { Queryable, Transaction } from "@mirabase/database"

import { utcTimestampText } from "../lifecycle/llm-usage-events.js"

/**
 * Space settings of dreaming: the only reader and writer of `memory_dream_settings` (migration 0104).
 *
 * `mode` only decides whether dreams run: with `off` nothing is scheduled, a manual trigger answers 409
 * `dreaming_disabled`, and a running run stops at its next chunk. No row means `propose`, so reads never write and the
 * first change inserts the row.
 *
 * This file only reads and writes the table and does not import `cloud-api/`. Request validation, lock order,
 * idempotency and audit are in `cloud-api/memory-settings-command.ts`: write authority, Space `FOR UPDATE` (owner
 * only), idempotency, then the settings row as the leaf.
 */

export const MEMORY_DREAMING_MODES = ["off", "propose"] as const
export type MemoryDreamingMode = (typeof MEMORY_DREAMING_MODES)[number]

export const DEFAULT_MEMORY_DREAMING_MODE: MemoryDreamingMode = "propose"

/**
 * Dormancy modes (migration 0107): `report` only reports, `apply` writes `dormant(unused)` marks. The column is
 * nullable and NULL means `report`: dormancy also affects confirmed facts by removing them from the new `MEMORY.md`
 * format, so the Space owner must opt in explicitly.
 */
export const MEMORY_DORMANCY_MODES = ["report", "apply"] as const
export type MemoryDormancyMode = (typeof MEMORY_DORMANCY_MODES)[number]

export const DEFAULT_MEMORY_DORMANCY_MODE: MemoryDormancyMode = "report"

/**
 * D4 modes (migration 0108): `off` (default) judges nothing; `shadow` judges, validates and records shadow judgments
 * without proposals; `propose` raises `open` proposals for judgments that pass validation. The column is nullable and
 * NULL means `off`: spending on the model requires the Space owner to opt in. With the deployment switch off no mode
 * calls the model.
 */
export const MEMORY_D4_MODES = ["off", "shadow", "propose"] as const
export type MemoryD4Mode = (typeof MEMORY_D4_MODES)[number]

export const DEFAULT_MEMORY_D4_MODE: MemoryD4Mode = "off"

export type MemorySettingsScope = { readonly tenantId: string; readonly spaceId: string }

/** Without a row `updatedBy` and `updatedAt` are absent, and the caller omits both fields from the response. */
export type MemorySettingsRecord = {
  readonly spaceId: string
  readonly mode: MemoryDreamingMode
  readonly dormancy: MemoryDormancyMode
  readonly d4: MemoryD4Mode
  readonly updatedBy?: string
  readonly updatedAt?: string
}

type SettingsRow = {
  readonly space_id: string
  readonly mode: MemoryDreamingMode
  readonly dormancy: MemoryDormancyMode | null
  readonly d4: MemoryD4Mode | null
  readonly updated_by: string
  readonly updated_at: string
}

const COLUMNS = `space_id, mode, dormancy, d4, updated_by, ${utcTimestampText("updated_at")} AS updated_at`

function recordOf(scope: MemorySettingsScope, row: SettingsRow | undefined): MemorySettingsRecord {
  if (row === undefined) {
    return { spaceId: scope.spaceId, mode: DEFAULT_MEMORY_DREAMING_MODE, dormancy: DEFAULT_MEMORY_DORMANCY_MODE, d4: DEFAULT_MEMORY_D4_MODE }
  }
  return {
    spaceId: row.space_id, mode: row.mode, dormancy: row.dormancy ?? DEFAULT_MEMORY_DORMANCY_MODE,
    d4: row.d4 ?? DEFAULT_MEMORY_D4_MODE,
    updatedBy: row.updated_by, updatedAt: row.updated_at,
  }
}

/**
 * Reads the settings. The caller has checked that the Space is visible. Without a row the defaults are returned and
 * nothing is written.
 */
export async function readMemorySettings(queryable: Queryable, scope: MemorySettingsScope): Promise<MemorySettingsRecord> {
  const rows = await queryable.query<SettingsRow>(
    `SELECT ${COLUMNS} FROM memory_dream_settings WHERE tenant = $1 AND space_id = $2`,
    [scope.tenantId, scope.spaceId],
  )
  return recordOf(scope, rows.rows[0])
}

/**
 * Writes the settings. The caller holds the Space row lock (owner). Omitted fields keep their value; without a row the
 * defaults apply (`mode` is written as `propose`, `dormancy` stays NULL). Writing the same value again still refreshes
 * `updated_*`: it is a real settings action.
 */
export async function writeMemorySettings(
  tx: Transaction,
  scope: MemorySettingsScope,
  input: {
    readonly mode?: MemoryDreamingMode | undefined
    readonly dormancy?: MemoryDormancyMode | undefined
    readonly d4?: MemoryD4Mode | undefined
    readonly principalId: string
  },
): Promise<MemorySettingsRecord> {
  const rows = await tx.query<SettingsRow>(
    `INSERT INTO memory_dream_settings AS current (tenant, space_id, mode, dormancy, d4, updated_by)
     VALUES ($1, $2, COALESCE($3, $6), $4, $7, $5)
     ON CONFLICT (tenant, space_id) DO UPDATE
        SET mode = COALESCE($3, current.mode), dormancy = COALESCE($4, current.dormancy),
            d4 = COALESCE($7, current.d4), updated_by = EXCLUDED.updated_by, updated_at = now()
     RETURNING ${COLUMNS}`,
    [scope.tenantId, scope.spaceId, input.mode ?? null, input.dormancy ?? null, input.principalId, DEFAULT_MEMORY_DREAMING_MODE, input.d4 ?? null],
  )
  return recordOf(scope, rows.rows[0])
}
