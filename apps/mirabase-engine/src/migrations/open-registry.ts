/**
 * The open-source edition: the core migration track and a `SchemaBuild` that adds nothing to the general schema.
 *
 * The core track starts at the baseline (`core-baseline.ts`). Append only: a released migration never changes, and the
 * next one takes the next number. Rules: `README.md` in this directory.
 */
import { CORE_BASELINE_MIGRATION } from "./core-baseline.js"
import { CUE_JOB_STAGE_MIGRATION } from "./core-cue-job-stage.js"
import { MEMORY_CUE_EMBEDDINGS_MIGRATION } from "./core-memory-cue-embeddings.js"
import type { SchemaBuild, SchemaEdition } from "./edition.js"
import { OPEN_ACCOUNT_SQL, OPEN_PLAN_SQL } from "./schema-sql.js"
import { CORE_TRACK, type Migration } from "./types.js"

export type { SchemaBuild, SchemaEdition } from "./edition.js"

export const CORE_MIGRATIONS: readonly Migration[] = [
  CORE_BASELINE_MIGRATION,
  MEMORY_CUE_EMBEDDINGS_MIGRATION,
  CUE_JOB_STAGE_MIGRATION,
]

/** The open-source build adds nothing to the general schema. */
export const OPEN_SCHEMA_BUILD: SchemaBuild = {
  edition: "open",
  definerRoutines: {},
  definerRoutineBodySha256: {},
  definerGuardedTables: [],
  tenantTables: [],
  tenantFreeTables: [],
  migrationOwnedTables: [],
  tenantPurge: { prepaidTables: [], prepaidRoutineTables: [], mcpOAuthTables: [] },
  accountSql: OPEN_ACCOUNT_SQL,
  planSql: OPEN_PLAN_SQL,
}

export const OPEN_EDITION: SchemaEdition = {
  build: OPEN_SCHEMA_BUILD,
  tracks: [{ track: CORE_TRACK, migrations: CORE_MIGRATIONS }],
}
