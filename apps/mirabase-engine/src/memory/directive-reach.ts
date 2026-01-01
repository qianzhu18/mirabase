import type { Queryable } from "@mirabase/database"

import { entryReadScopeSql } from "../access/space-access.js"
import { labelLaneSql, labelScopeDimensions } from "../entries/label-lanes.js"
import { WRITER_RECORDED_SINCE_KEY } from "../migrations/schema-names.js"

/**
 * What a user directive ("forget X", "do not bring up X") may act on: the entries whose memories it retires
 * (`consolidation/directive-retirement.ts`) and whose sentences it masks (`recall/directive-masking.ts`). Both paths
 * ask here, so what is retired and what is masked agree.
 *
 * A directive is said in a conversation batch, and it reaches only what the writer of that batch could read, by the
 * rules of a read:
 * - the batch's Space (already required by both paths);
 * - the batch's memory scope: a project directive covers project memories, an agent's private directive that agent's
 *   private memories, never another agent's;
 * - the batch's label lane (`entries/label-lanes.ts`): the same labels on the scope dimensions, as for supersession, so
 *   one customer's directive in a shared Space does not reach another customer's memories;
 * - the read root of the writing principal in the Space and the metadata scope of the writing key
 *   (`entryReadScopeSql`), read when the directive is applied, so a narrowing made since also narrows the directive.
 *
 * The writer is what the batch recorded when it was written (`captures.provenance.conversationWriter`,
 * `cloud-api/entry-ingest.ts`): the principal and the key. A key that has since been deleted reaches nothing.
 *
 * A batch that recorded no writer or no message roles was written before these were kept. Its directives
 * keep the reach they had then, the whole Space, when the directive itself was on record before (`LEGACY_CUTOFF_KEY`:
 * its fact was created before the migration that shipped with writer recording ran): a forget request a user made
 * before the upgrade keeps hiding what it hid. A directive distilled from such a batch since
 * (a re-distillation, whose transcript cannot be read with certainty) reaches nothing: it is recorded but never applied
 * (security review 1129 #7).
 */

/**
 * The `meta` row holding the time `conversationWriter` began to be recorded: on a database that existed before then, a
 * directive fact created earlier was distilled by or before. The row is written when such a database's ledger is
 * adopted (`migrations/legacy-adoption.ts`, from the time the migration that shipped with writer recording ran). A
 * database installed from the baseline has no such row, and nothing in it is earlier.
 */
export const LEGACY_CUTOFF_KEY = WRITER_RECORDED_SINCE_KEY

/** Whether the directive fact was on record before writers were recorded (`LEGACY_CUTOFF_KEY`). */
async function recordedBeforeRc10(db: Queryable, tenant: string, factId: string): Promise<boolean> {
  const rows = await db.query(
    `SELECT 1 FROM facts f
      WHERE f.tenant = $1 AND f.id = $2
        AND f.created_at < (SELECT m.value::timestamptz FROM meta m WHERE m.key = $3)`,
    [tenant, factId, LEGACY_CUTOFF_KEY],
  )
  return rows.rows.length > 0
}

type DirectiveSource = {
  readonly id: string
  readonly collection_id: string | null
  readonly memory_scope: string | null
  readonly writer: { readonly principal_id?: unknown; readonly key_id?: unknown } | null
  readonly roles: unknown
  readonly owner: string | null
}

type KeyRow = { readonly principal_id: string; readonly scoped: boolean }

/** A directive: its fact and the conversation batch it was distilled from. */
export type DirectiveRef = { readonly factId: string; readonly entryId: string }

/** Among `entryIds` (entries of the directive's Space), the entries the directive may act on. */
export async function entriesInDirectiveReach(
  db: Queryable,
  tenant: string,
  directive: DirectiveRef,
  entryIds: readonly string[],
): Promise<ReadonlySet<string>> {
  if (entryIds.length === 0) return new Set()
  const directiveEntryId = directive.entryId
  const source = (await db.query<DirectiveSource>(
    `SELECT d.id, d.collection_id, d.memory_scope, space.owner_principal_id AS owner,
            cap.provenance -> 'conversationWriter' AS writer, cap.provenance -> 'conversationRoles' AS roles
       FROM entries d
       LEFT JOIN collections space ON space.tenant = d.tenant AND space.id = d.collection_id
       LEFT JOIN captures cap ON cap.version_id = COALESCE(d.current_version_id, d.latest_version_id)
      WHERE d.tenant = $1 AND d.id = $2`,
    [tenant, directiveEntryId],
  )).rows[0]
  if (source === undefined || source.collection_id === null) return new Set()
  if (source.writer === null || !Array.isArray(source.roles)) {
    // Before a directive reached its whole Space; both callers pass entries of that Space only.
    return await recordedBeforeRc10(db, tenant, directive.factId) ? new Set(entryIds) : new Set()
  }
  const keyId = typeof source.writer.key_id === "string" ? source.writer.key_id : undefined
  const key = keyId === undefined ? undefined : (await db.query<KeyRow>(
    "SELECT principal_id, metadata_scope IS NOT NULL AS scoped FROM api_keys WHERE tenant = $1 AND id = $2",
    [tenant, keyId],
  )).rows[0]
  if (keyId !== undefined && key === undefined) return new Set()
  const principal = typeof source.writer.principal_id === "string" ? source.writer.principal_id : key?.principal_id ?? source.owner
  if (principal === null) return new Set()
  const params: unknown[] = [tenant, directiveEntryId, [...new Set(entryIds)], principal]
  const dimensions = await labelScopeDimensions(db, tenant)
  const lane = dimensions.length === 0 ? "" : (() => {
    const placeholder = `$${String(params.push([...dimensions]))}::text[]`
    return `AND ${labelLaneSql("t", placeholder)} = ${labelLaneSql("d", placeholder)}`
  })()
  const readScope = entryReadScopeSql("t", "$4", {
    ownAgentMemory: source.memory_scope === `agent:${principal}`,
    ...(key?.scoped === true && keyId !== undefined ? { labelScopeKeyId: keyId } : {}),
  })
  const rows = await db.query<{ readonly id: string }>(
    `SELECT t.id FROM entries t
       JOIN entries d ON d.tenant = t.tenant AND d.id = $2
      WHERE t.tenant = $1 AND t.id = ANY($3::text[]) AND t.collection_id = d.collection_id
        AND COALESCE(t.memory_scope, 'project') = COALESCE(d.memory_scope, 'project')
        ${lane}
        AND ${readScope}`,
    params,
  )
  return new Set(rows.rows.map((row) => row.id))
}

/**
 * Among `entryIds`, the entries a principal (and the key it used, if any) can read now by the per-entry rules of a read
 * (`entryReadScopeSql`: read root in the Space, metadata scope of the key). Used to keep what a forget recorded
 * (`ForgottenBy` in `memory/provenance.ts`) from acting, at a later distillation, on entries its maker could not read.
 * A key that no longer exists reads nothing.
 */
export async function entriesReadableBy(
  db: Queryable,
  tenant: string,
  reader: { readonly principalId: string; readonly keyId?: string },
  entryIds: readonly string[],
): Promise<ReadonlySet<string>> {
  if (entryIds.length === 0) return new Set()
  const key = reader.keyId === undefined ? undefined : (await db.query<KeyRow>(
    "SELECT principal_id, metadata_scope IS NOT NULL AS scoped FROM api_keys WHERE tenant = $1 AND id = $2",
    [tenant, reader.keyId],
  )).rows[0]
  if (reader.keyId !== undefined && key === undefined) return new Set()
  const readScope = entryReadScopeSql("t", "$3", {
    ownAgentMemory: false,
    ...(key?.scoped === true && reader.keyId !== undefined ? { labelScopeKeyId: reader.keyId } : {}),
  })
  const rows = await db.query<{ readonly id: string }>(
    `SELECT t.id FROM entries t WHERE t.tenant = $1 AND t.id = ANY($2::text[]) AND ${readScope}`,
    [tenant, [...new Set(entryIds)], reader.principalId],
  )
  return new Set(rows.rows.map((row) => row.id))
}
