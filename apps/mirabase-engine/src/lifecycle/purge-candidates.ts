import type { Engine } from "../engine.js"
import { hashBytes, hashParts } from "../processing/lineage-hash.js"
import { LifecycleStateError, MissingLifecycleReferenceError } from "./errors.js"

type PurgeRow = {
  readonly id: string
  readonly phase: "prepared" | "relational_completed" | "blob_cleanup" | "completed"
}

type CandidateRow = {
  readonly l0_path: string
  readonly content_hash: string | null
  readonly kind: "capture" | "snapshot"
}

export type PurgeIdentity = {
  readonly id: string
  readonly tenant: string
  readonly entryId: string
}

async function contentHashFor(engine: Engine, candidate: CandidateRow): Promise<string> {
  if (candidate.content_hash !== null) return candidate.content_hash
  if (!engine.l0.has(candidate.l0_path)) {
    throw new MissingLifecycleReferenceError(candidate.kind, candidate.l0_path)
  }
  return hashBytes(await engine.l0.getBytes(candidate.l0_path))
}

// The tenant is a parameter, not read from the engine: the caller is the worker's purge stage, where the tenant can
// only come from the job row (see ingest/job-row.ts). It also becomes `PurgeIdentity.tenant`, which scopes the whole
// cascade in `completeRelationalPurge`.
export async function preparePurge(engine: Engine, tenant: string, entryId: string): Promise<PurgeIdentity> {
  const entry = await engine.db.query<{ readonly deleted: boolean }>(
    "SELECT deleted FROM entries WHERE tenant = $1 AND id = $2",
    [tenant, entryId],
  )
  if (entry.rows[0] === undefined) throw new MissingLifecycleReferenceError("entry", entryId)
  if (!entry.rows[0].deleted) throw new LifecycleStateError("active")
  const identity = {
    id: `purge_${hashParts([tenant, entryId]).slice(0, 32)}`,
    tenant,
    entryId,
  }
  const existing = await engine.db.query<PurgeRow>(
    "SELECT id, phase FROM lifecycle_purges WHERE tenant = $1 AND entry_id = $2",
    [tenant, entryId],
  )
  if (existing.rows[0] !== undefined) return identity

  // `l0_path IS NOT NULL` excludes external originals: the candidate table is keyed by local L0 path and reclaimed with
  // `engine.l0.delete`. External objects are reclaimed in `release-objects.ts`, before the closure is deleted.
  const captures = await engine.db.query<CandidateRow>(
    `SELECT DISTINCT c.l0_path, a.content_hash, 'capture'::text AS kind
       FROM captures c
       JOIN versions v ON v.id = c.version_id
       LEFT JOIN artifacts a
         ON a.source_table = 'captures' AND a.source_id = c.id
      WHERE v.entry_id = $1 AND c.l0_path IS NOT NULL`,
    [entryId],
  )
  const snapshots = await engine.db.query<CandidateRow>(
    `SELECT DISTINCT source_id AS l0_path, content_hash, 'snapshot'::text AS kind
       FROM artifacts
      WHERE entry_id = $1 AND source_table = 'snapshots'
        AND (kind = 'snapshot' OR source_id LIKE 'table-grids/%')`,
    [entryId],
  )
  const candidates = new Map<string, { readonly hash: string; readonly kind: CandidateRow["kind"] }>()
  for (const candidate of [...captures.rows, ...snapshots.rows]) {
    candidates.set(candidate.l0_path, {
      hash: await contentHashFor(engine, candidate),
      kind: candidate.kind,
    })
  }

  await engine.db.transaction(async (tx) => {
    await tx.query(
      `INSERT INTO lifecycle_purges (id, tenant, entry_id, phase)
       VALUES ($1, $2, $3, 'prepared')
       ON CONFLICT (entry_id) DO NOTHING`,
      [identity.id, identity.tenant, identity.entryId],
    )
    for (const [path, candidate] of candidates) {
      await tx.query(
        `INSERT INTO purge_blob_candidates (purge_id, l0_path, content_hash, kind)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (purge_id, l0_path) DO NOTHING`,
        [identity.id, path, candidate.hash, candidate.kind],
      )
    }
  })
  return identity
}

export async function releasePurgeBlobs(engine: Engine, purge: PurgeIdentity): Promise<void> {
  const state = await engine.db.query<PurgeRow>(
    "SELECT id, phase FROM lifecycle_purges WHERE id = $1",
    [purge.id],
  )
  const phase = state.rows[0]?.phase
  if (phase === undefined || phase === "prepared") {
    throw new LifecycleStateError(phase ?? "missing")
  }
  if (phase === "completed") return
  await engine.db.query(
    "UPDATE lifecycle_purges SET phase = 'blob_cleanup', updated_at = now() WHERE id = $1",
    [purge.id],
  )
  const candidates = await engine.db.query<{ readonly l0_path: string }>(
    `SELECT l0_path
       FROM purge_blob_candidates
      WHERE purge_id = $1 AND disposition = 'pending'
      ORDER BY l0_path`,
    [purge.id],
  )
  for (const candidate of candidates.rows) {
    // Branch rows that still name the blob keep it too.
    const references = await engine.db.query<{ readonly count: number }>(
      `SELECT ((SELECT count(*) FROM captures WHERE l0_path = $1)
             + (SELECT count(*) FROM branch_nodes WHERE tenant = $2 AND l0_path = $1)
             + (SELECT count(*) FROM branch_checkpoint_nodes WHERE tenant = $2 AND l0_path = $1)
             + (SELECT count(*) FROM branch_objects WHERE tenant = $2 AND l0_path = $1))::int AS count`,
      [candidate.l0_path, purge.tenant],
    )
    const shared = (references.rows[0]?.count ?? 0) > 0
    if (!shared) await engine.l0.delete(candidate.l0_path)
    await engine.db.query(
      `UPDATE purge_blob_candidates
          SET disposition = $2, updated_at = now()
        WHERE purge_id = $1 AND l0_path = $3`,
      [purge.id, shared ? "shared" : "deleted", candidate.l0_path],
    )
  }
  await engine.db.transaction(async (tx) => {
    await tx.query(
      `UPDATE lifecycle_purges
          SET phase = 'completed', completed_at = now(), updated_at = now()
        WHERE id = $1`,
      [purge.id],
    )
    await tx.query(
      `UPDATE entries
          SET deletion_status = 'cleanup_completed', updated_at = now()
        WHERE id = $1`,
      [purge.entryId],
    )
  })
}
