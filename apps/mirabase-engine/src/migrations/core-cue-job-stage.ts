/**
 * Core migration 3: the queue learns the `cue` job stage (`ingest/stage-cue.ts`), the step after publish that asks the
 * configured model for a memory's "applies when" cues when its writer gave none.
 *
 * - The enqueue trigger `assign_job_fair_rank` puts `cue` in class 1 (enrichment) with relate, classify, summarize and
 *   distill: a model call after publish must not take a worker lane from the work that makes content searchable. The
 *   function is rewritten whole; only the stage list changes. No queued row is re-ranked, since no `cue` job exists
 *   before this migration. `jobs/job-class.ts` is the same rule in TypeScript (`job-class.test.ts` reconciles them).
 * - `jobs_active_cue_entry_uq`: at most one queued, running or not-configured `cue` job per entry, the shape of the
 *   classify, summarize and distill indexes. The unit is the entry, not the version: a newer version repoints the
 *   queued job. The partial index matches no row when built.
 *
 * Not backward compatible: it rewrites a trigger function, and an engine from before it does not know the stage. Such
 * an engine would claim a `cue` job a newer one queued and fail to read its own claim. Requires a downtime upgrade.
 */
import type { Transaction } from "../db/db-contract.js"
import { MigrationVerificationError, type Migration } from "./types.js"

export const CUE_JOB_STAGE_VERSION = 3

export const CUE_JOB_ENTRY_INDEX = "jobs_active_cue_entry_uq"

/** The trigger function with the given stages in class 1. The body is the baseline's except for that list. */
function assignJobFairRankSql(enrichStages: readonly string[]): string {
  return `CREATE OR REPLACE FUNCTION assign_job_fair_rank() RETURNS trigger
    LANGUAGE plpgsql
    AS $_$
BEGIN
  NEW.fair_class := CASE WHEN NEW.stage IN (${enrichStages.map((stage) => `'${stage}'`).join(", ")}) THEN 1 ELSE 0 END;
  IF NEW.stage = 'parse' AND EXISTS (
    SELECT 1 FROM captures AS cap
     WHERE cap.version_id = NEW.version_id
       AND (lower(COALESCE(cap.meta ->> 'mime', '')) ~ '^(audio|video)/'
            OR (lower(COALESCE(cap.meta ->> 'mime', '')) ~ '^image/' AND lower(COALESCE(cap.meta ->> 'mime', '')) !~ '^image/svg')
            OR lower(COALESCE(cap.meta ->> 'filename', '')) ~ '[.](png|jpe?g|gif|webp|heic|heif|tiff?|bmp|mp3|m4a|wav|aac|ogg|oga|flac|opus|amr|mp4|m4v|mov|mkv|webm|avi)$')
  ) THEN
    NEW.fair_class := 2;
  END IF;
  IF NEW.fair_flow = '' THEN
    NEW.fair_flow := COALESCE((SELECT collection_id FROM entries WHERE id = NEW.entry_id AND tenant = NEW.tenant), '');
  END IF;
  IF NEW.fair_rank IS NOT NULL THEN
    RETURN NEW;
  END IF;
  NEW.fair_rank := GREATEST(
    COALESCE((SELECT max(fair_rank) + 1 FROM jobs
               WHERE tenant = NEW.tenant AND fair_flow = NEW.fair_flow AND fair_class = NEW.fair_class
                 AND status = 'queued'), 0),
    COALESCE((SELECT fair_rank FROM job_fair_frontier WHERE fair_class = NEW.fair_class), 0)
  );
  RETURN NEW;
END;
$_$;`
}

const BASELINE_ENRICH_STAGES = ["relate", "classify", "summarize", "distill"] as const

export const CUE_JOB_STAGE_SQL = `
${assignJobFairRankSql([...BASELINE_ENRICH_STAGES, "cue"])}

CREATE UNIQUE INDEX ${CUE_JOB_ENTRY_INDEX}
  ON jobs (tenant, entry_id)
  WHERE stage = 'cue' AND status IN ('queued', 'running', 'not_configured');
`

/**
 * Undoes this migration's schema changes, for the test drills that take a database back to the moment of the ledger
 * split (`testing/rollback-track-migrations.ts`). Never run against a database that serves.
 */
export const CUE_JOB_STAGE_ROLLBACK_SQL = `
DROP INDEX IF EXISTS ${CUE_JOB_ENTRY_INDEX};
${assignJobFairRankSql(BASELINE_ENRICH_STAGES)}
`

// Frozen by core-cue-job-stage.test.ts.
export const CUE_JOB_STAGE_CHECKSUM = "b2908e23ab5ef744e5b50f3daeb38d05d340f7c1455388dfd185ec37a8a34b99"

async function verifyCueJobStage(tx: Transaction): Promise<void> {
  const index = await tx.query<{ readonly indexdef: string }>(
    "SELECT indexdef FROM pg_indexes WHERE schemaname = current_schema() AND indexname = $1",
    [CUE_JOB_ENTRY_INDEX],
  )
  const definition = index.rows[0]?.indexdef ?? ""
  if (!definition.includes("UNIQUE") || !definition.includes("'cue'")) {
    throw new MigrationVerificationError(CUE_JOB_STAGE_VERSION, CUE_JOB_ENTRY_INDEX)
  }
  const trigger = await tx.query<{ readonly body: string }>(
    `SELECT p.prosrc AS body FROM pg_proc p
      WHERE p.pronamespace = current_schema()::regnamespace AND p.proname = 'assign_job_fair_rank'`,
  )
  if (trigger.rows.length !== 1 || !(trigger.rows[0]?.body ?? "").includes("'distill', 'cue'")) {
    throw new MigrationVerificationError(CUE_JOB_STAGE_VERSION, "assign_job_fair_rank")
  }
}

export const CUE_JOB_STAGE_MIGRATION: Migration = {
  version: CUE_JOB_STAGE_VERSION,
  name: "cue-job-stage",
  sql: CUE_JOB_STAGE_SQL,
  checksum: CUE_JOB_STAGE_CHECKSUM,
  verify: verifyCueJobStage,
}
