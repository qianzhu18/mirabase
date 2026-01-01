import { DURATION_BUCKETS_SECONDS, counter, gauge, histogram } from "./metrics.js"

/**
 * Engine metric definitions. Every label must state the upper bound of its value set here; a value without a bound
 * cannot be a label.
 *
 * Never labels: `tenant`, `entry_id`, `user`, `query`, `url`, the real request path. Each is unbounded and would create
 * one time series per value. Per-tenant diagnosis uses the structured log and `recall_traces`.
 *
 * Model names are not labels either: a model rollout would double every series, and the name is already in the log.
 */

/** Groups an HTTP status into five classes; the exact code is in the log. */
export function statusClass(status: number): string {
  if (status >= 500) return "5xx"
  if (status >= 400) return "4xx"
  if (status >= 300) return "3xx"
  if (status >= 200) return "2xx"
  return "other"
}

// Labels: route = route template (about 90 registered routes, including the unmatched `/*`), method = 7 HTTP verbs,
// status_class = 5 classes.
export const httpRequests = counter(
  "mirabase_http_requests_total",
  "HTTP requests handled, by route template and status class.",
  ["route", "method", "status_class"],
)

export const httpDuration = histogram(
  "mirabase_http_request_duration_seconds",
  "HTTP request duration.",
  ["route", "method"],
)

// Labels: mode = retrieve|answer (2), profile = knowledge|memory|experience (3).
export const recallDuration = histogram(
  "mirabase_recall_duration_seconds",
  "Recall pipeline duration.",
  ["mode", "profile"],
)

/**
 * Duration of each stage inside a recall, breaking down `mirabase_recall_duration_seconds`. Label `stage` is one of
 * five constants: embed, dense, fts, rerank, rehydrate.
 */
export const recallStageDuration = histogram(
  "mirabase_recall_stage_duration_seconds",
  "Recall pipeline sub-stage duration.",
  ["stage"],
  DURATION_BUCKETS_SECONDS,
)

// Result count per recall; a collapse to 0 points to a miscalibrated score floor. Buckets are counts, not seconds.
export const recallResults = histogram(
  "mirabase_recall_results",
  "Number of results returned by a recall.",
  ["mode"],
  [0, 1, 2, 4, 8, 16, 24, 50],
)

// Labels: branch = seven fixed branch names (the catch sites in `recall.ts`).
export const recallBranchFailures = counter(
  "mirabase_recall_branch_failures_total",
  "Recall retrieval branches that failed and returned no hits.",
  ["branch"],
)

// Labels: stage = 12 `JOB_STAGES`, outcome = 5 terminal states. Upper bound 60.
export const jobCompleted = counter(
  "mirabase_job_completed_total",
  "Jobs that reached a terminal outcome, by stage.",
  ["stage", "outcome"],
)

// Counts only committed terminal job failures; main = parse/index/publish, side = the six side stages. Deletion and
// projection keep their own metrics. There are 9 valid chain × stage combinations.
export const processingFailures = counter(
  "mirabase_processing_failures_total",
  "Committed terminal processing failures, separated into main chain and side stages.",
  ["chain", "stage"],
)

export const jobDuration = histogram(
  "mirabase_job_duration_seconds",
  "Job stage duration from claim to terminal outcome.",
  ["stage"],
  DURATION_BUCKETS_SECONDS,
)

// Labels: reason_code = filetrans_unavailable|object_store_missing|too_short|unsupported_input|timeout|quota|other (7).
// No provider message or model name.
export const asrFiletransFallback = counter(
  "mirabase_asr_filetrans_fallback_total",
  "File transcription fallbacks to synchronous ASR.",
  ["reason_code"],
)

// Labels: outcome = requeued|failed (2). A lease reclaim is the only signal that a holder died.
export const jobLeaseReclaimed = counter(
  "mirabase_job_lease_reclaimed_total",
  "Expired job leases recovered by the reclaim timer.",
  ["outcome"],
)

// Counted only after the reclaim transaction commits. Labels: resource = entry|projection.
export const jobLeaseReclaimSkipped = counter(
  "mirabase_job_lease_reclaim_skipped_total",
  "Expired jobs skipped because their entry or projection work is locked.",
  ["resource"],
)

// Labels: outcome = succeeded|partial_failure|failed (3). One run is one batch.
export const orphanUploadCleanupRuns = counter(
  "mirabase_orphan_upload_cleanup_runs_total",
  "Scheduled orphan-upload cleanup batches by outcome.",
  ["outcome"],
)

// Labels: outcome = claimed|aborted|deleted|failed (4). Counts objects.
export const orphanUploadCleanupRecords = counter(
  "mirabase_orphan_upload_cleanup_records_total",
  "Orphan-upload cleanup records by terminal batch outcome.",
  ["outcome"],
)

/** Bounded failure code plus disposition makes retry storms and human intervention visible. */
export const orphanUploadCleanupFailures = counter(
  "mirabase_orphan_upload_cleanup_failures_total",
  "Orphan-upload cleanup failures by retry disposition and normalized provider error code.",
  ["disposition", "code"],
)

export const orphanUploadCleanupDuration = histogram(
  "mirabase_orphan_upload_cleanup_duration_seconds",
  "Duration of a scheduled orphan-upload cleanup batch.",
  [],
  DURATION_BUCKETS_SECONDS,
)

// Labels: outcome = succeeded|failed|stopped (3).
export const idempotencySweepRuns = counter(
  "mirabase_idempotency_sweep_runs_total",
  "Scheduled expired Cloud idempotency ledger sweeps by outcome.",
  ["outcome"],
)

// Labels: outcome = deleted (1). Counts physically deleted rows.
export const idempotencySweepRecords = counter(
  "mirabase_idempotency_sweep_records_total",
  "Expired Cloud idempotency ledger records physically deleted.",
  ["outcome"],
)

export const idempotencySweepDuration = histogram(
  "mirabase_idempotency_sweep_duration_seconds",
  "Duration of a scheduled expired Cloud idempotency ledger sweep.",
  [],
  DURATION_BUCKETS_SECONDS,
)

// Labels: collection = chunk|centroid (2), kind = missing|stale|orphan (3). Upper bound 6. Each projection
// reconciliation run adds its drift counts here and also writes them as a row in `search_projection_drift_snapshots`
// (migration 0036), which survives restarts.
export const projectionDrift = counter(
  "mirabase_projection_drift_total",
  "Search projection reconciliation drift detected, by collection and kind.",
  ["collection", "kind"],
)

// Labels: outcome = succeeded|skipped|stopped|failed (4). One run is one periodic scan. `skipped` means another replica
// holds the lease; it is kept apart from `failed` so that a cluster where no run succeeds is visible.
export const projectionReconcileRuns = counter(
  "mirabase_projection_reconcile_runs_total",
  "Scheduled search projection reconciliation sweeps by outcome.",
  ["outcome"],
)

// No labels. Outbox rows dead-lettered after a projection job exhausts `MAX_JOB_ATTEMPTS` (`applyTerminalFailure` in
// `jobs/transitions.ts`). Without it such an entry would be silently missing from retrieval.
export const projectionOutboxDead = counter(
  "mirabase_projection_outbox_dead_total",
  "Search projection outbox intents dead-lettered after exhausting job attempts.",
)

// Labels: reason = pending|dead (2). Intents that nothing was working on and that the short-interval sweep
// (`search-projection/pending-requeue.ts`) gave a new projection job. Anything but an occasional increment means
// projection jobs are being lost or keep failing.
export const projectionOutboxRequeued = counter(
  "mirabase_projection_outbox_requeued_total",
  "Search projection outbox intents without a live job that were given a new one, by the state they were found in.",
  ["reason"],
)

// Two gauges for the lexical side table (migration 0128), refreshed by the worker pool on every cleanup tick.
// - distrusted: 1 when `meta` holds the marker that the side table must not be trusted; lexical search then uses the
//   statement that does not depend on it (slow but complete). The marker is sticky and must be removed by an operator
//   after the repair described in `migrations/0128-chunk-lexemes.ts`. Alert when it is not 0.
// - rekey queue: entries waiting for keys. Their Spaces use the original statement meanwhile; a value that stays high
//   means the worker is not running or keeps failing.
export const lexicalIndexDistrusted = gauge(
  "mirabase_lexical_index_distrusted",
  "1 while the lexical side table is flagged as distrusted and every lexical read uses the statement that does not depend on it.",
)
export const lexicalRekeyQueueEntries = gauge(
  "mirabase_lexical_rekey_queue_entries",
  "Entries waiting for their lexical keys to be written; their Spaces are read without the side table meanwhile.",
)
// Removal markers (`recall/lexeme-removals.ts`), refreshed only when `MIRABASE_LEXICAL_INDEX=on` and the runtime role
// can vacuum the side table.
// - last vacuum duration: the interval between vacuums is 10 times this value; steady growth means the side table or
//   its GIN index is growing.
// - oldest marker age: Spaces with a marker use the original statement. Normally one or two vacuum intervals; steady
//   growth means the removable horizon is held back (long transaction, logical backup, replication slot) or the Space
//   keeps deleting rows.
export const lexicalVacuumLastDurationSeconds = gauge(
  "mirabase_lexical_vacuum_last_duration_seconds",
  "Duration of the last VACUUM of the lexical side table run by the worker to clear removal marks.",
)
export const lexicalRemovalOldestMarkAgeSeconds = gauge(
  "mirabase_lexical_removal_oldest_mark_age_seconds",
  "Age of the oldest removal mark; Spaces with a mark are read without the side table until a later vacuum clears it.",
)

// No labels. Age of the oldest pending projection intent across all tenants, refreshed by each periodic reconciliation
// run (`search-projection/reconcile-schedule.ts`). Backlog age is the alert signal for a stuck projection pipeline.
export const projectionOutboxPendingAge = gauge(
  "mirabase_projection_outbox_pending_age_seconds",
  "Age of the oldest pending search projection outbox intent, as of the last reconciliation sweep.",
)

// Labels: reason = not_configured|unavailable (2). The dense candidate retrieval port has a single implementation, the
// vector index, with no fallback; when it yields no candidates, recall degrades to FTS-only instead of failing.
// not_configured = the deployment has no vector index projection backend; unavailable = the call failed at runtime.
// Counted at most once per `recall()`, not per branch, because both dense branches share the port and usually fail
// together.
export const recallDegraded = counter(
  "mirabase_recall_degraded_total",
  "Recalls that fell back to FTS-only because the dense candidate index was unavailable, by reason.",
  ["reason"],
)
