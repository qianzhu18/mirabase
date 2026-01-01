import { runAcrossAllTenants } from "@mirabase/database"
import type { Engine } from "../engine.js"
import { withEngineTenant } from "../engine.js"
import { EngineError } from "../engine-error.js"
import { createEntryWithAuthority } from "../entries/entry-create.js"
import { sealEntryWriteActor } from "../entries/entry-write-authority.js"
import { KNOWLEDGE_APPEND_AUTHORIZATION } from "../authority/tier-policy.js"
import { EntryInputSchema } from "../contract.js"
import {
  assertImportItemLease, checkpointImportItem, claimImportItem, finishImportRun,
  IMPORT_ITEM_LEASE_SECONDS,
} from "./run.js"
import { CLOUD_IMPORT_COLUMNS, StoredImportDelegationSchema, type CloudImportRow, importFingerprint } from "./cloud-store.js"

/**
 * Accepts at most one item per round. The claim and checkpoint of runs and items recover across processes; an
 * in-process Promise is not a queue.
 */
export async function processOneCloudImportItem(engine: Engine): Promise<boolean> {
  const candidates = await runAcrossAllTenants("cloud-import-worker-discovery", () => engine.db.query<CloudImportRow>(
    `SELECT ${CLOUD_IMPORT_COLUMNS} FROM import_runs WHERE principal_id IS NOT NULL
      AND cloud_import_kind = 'urls' AND status IN ('queued','running') AND cancel_requested = false
      ORDER BY updated_at, tenant, id LIMIT 1`,
  ))
  const run = candidates.rows[0]
  if (run === undefined) return false
  const scoped = withEngineTenant(engine, run.tenant)
  await scoped.db.transaction(async (tx) => {
    const current = await tx.query<{ readonly id: string }>(
      `UPDATE import_runs SET status = 'running', updated_at = now()
        WHERE tenant = $1 AND id = $2 AND principal_id = $3 AND cancel_requested = false
          AND status IN ('queued','running') RETURNING id`, [run.tenant, run.id, run.principal_id],
    )
    if (current.rows.length === 0) return
    await tx.query(
      `UPDATE import_items SET status = 'pending', claim_token = NULL, claimed_at = NULL, updated_at = now()
        WHERE tenant = $1 AND run_id = $2 AND status = 'processing'
          AND claimed_at <= clock_timestamp() - ($3 || ' seconds')::interval`,
      [run.tenant, run.id, String(IMPORT_ITEM_LEASE_SECONDS)],
    )
  })
  const item = await claimImportItem(scoped, { runId: run.id, claimToken: crypto.randomUUID() })
  if (item === undefined) {
    await finishImportRun(scoped, run.id)
    return false
  }
  const lease = { tenant: run.tenant, runId: run.id, position: item.position, claimToken: item.claim_token }
  try {
    const delegation = run.cloud_delegation === null ? undefined : StoredImportDelegationSchema.parse(run.cloud_delegation)
    // Identity comes only from the accepted server-side ledger; the JWT is neither stored nor replayed. The real
    // directory capability and the Space owner are checked again in the write transaction.
    const actor = sealEntryWriteActor({
      tenantId: run.tenant, principalId: run.principal_id,
      ...(delegation === undefined ? {} : { delegation }),
    })
    const input = EntryInputSchema.parse(item.payload)
    if (input.kind !== "url") throw new EngineError("validation_error", 422, "URL import has an invalid source")
    await createEntryWithAuthority(scoped, {
      request: {
        input, options: { dedupe: false },
        idempotency_key: `cloud-import:${importFingerprint([run.tenant, run.principal_id, run.library_id, run.id, item.position])}`,
        source: { source_type: "webpage", tier: "knowledge", collection_id: run.library_id, canonical_url: input.url },
      },
      actor, authorization: KNOWLEDGE_APPEND_AUTHORIZATION,
      relation: {
        authorize: async (tx) => {
          // Same lock order as cancel: run, then item. If cancel commits first, the old token cannot write another
          // Entry.
          const active = await tx.query<{ readonly id: string }>(
            `SELECT id FROM import_runs WHERE tenant = $1 AND id = $2 AND principal_id = $3
              AND status = 'running' AND cancel_requested = false FOR UPDATE`,
            [run.tenant, run.id, run.principal_id],
          )
          if (active.rows.length === 0) throw new EngineError("import_lease_lost", 409, "Import task was cancelled")
          await assertImportItemLease(tx, lease)
        },
        link: async (tx, target) => {
          const checkpointed = await checkpointImportItem(tx, { ...lease, status: "succeeded", entryId: target.entryId })
          if (!checkpointed) throw new EngineError("import_lease_lost", 409, "Import item lease expired")
          // Pin the immutable accepted Version. Later user edits must not rewrite this task's outcome.
          await tx.query(
            `UPDATE import_items SET metadata = jsonb_strip_nulls(jsonb_build_object('version_id', COALESCE($5::text, e.latest_version_id), 'proposal_id', $6::text))
              FROM entries e WHERE import_items.tenant = $1 AND import_items.run_id = $2
                AND import_items.position = $3 AND e.tenant = $1 AND e.id = $4`,
            [run.tenant, run.id, item.position, target.entryId, target.versionId ?? null, target.proposalId ?? null],
          )
        },
      },
    })
  } catch (error) {
    const code = error instanceof EngineError && (error.status === 403 || error.status === 404) ? "forbidden"
      : error instanceof EngineError && error.status === 503 ? "unavailable"
      : error instanceof EngineError && error.status === 422 ? "invalid_source" : "write_failed"
    await scoped.db.transaction((tx) => checkpointImportItem(tx, {
      ...lease, status: "failed", error: { code, message: "Import item was not accepted; inspect the App or retry failed items." },
    }))
  }
  await finishImportRun(scoped, run.id)
  return true
}
