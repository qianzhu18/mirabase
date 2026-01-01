import { acquireAdvisoryXactLock } from "./advisory-lock.js"
import type { Transaction } from "@mirabase/database"
import { newId } from "../ids.js"

/**
 * Resolve the frozen Evo "no collection selected" shape to one real tenant Space.
 *
 * Cloud writes always provide an authorized Space id and never enter this adapter. For a legacy
 * tenant, a sole active owner default is still unambiguous. Otherwise we create one internal,
 * tenant-scoped compatibility Space; the dedicated column and partial unique index from migration
 * 0050 make that choice stable without reintroducing NULL as a second identity.
 */
export async function requiredSpaceId(
  tx: Transaction,
  tenant: string,
  requested: string | null | undefined,
): Promise<string> {
  if (requested !== undefined && requested !== null) return requested

  await acquireAdvisoryXactLock(tx, ["legacy-default-space", tenant])
  const compatibility = await tx.query<{ readonly id: string }>(
    `SELECT id FROM collections
      WHERE tenant = $1 AND legacy_default_space = TRUE
        AND state = 'active' AND deleted = FALSE`,
    [tenant],
  )
  const existingCompatibility = compatibility.rows[0]
  if (existingCompatibility !== undefined) return existingCompatibility.id

  const ownerDefaults = await tx.query<{ readonly id: string }>(
    `SELECT id FROM collections
      WHERE tenant = $1 AND is_default = TRUE
        AND state = 'active' AND deleted = FALSE
      ORDER BY id LIMIT 2`,
    [tenant],
  )
  const soleDefault = ownerDefaults.rows.length === 1 ? ownerDefaults.rows[0] : undefined
  if (soleDefault !== undefined) return soleDefault.id

  return insertCompatibilitySpace(tx, tenant)
}

async function insertCompatibilitySpace(tx: Transaction, tenant: string): Promise<string> {

  const id = newId("col")
  const created = await tx.query<{ readonly id: string }>(
    `INSERT INTO collections (
       id, tenant, name, description, metadata, owner_principal_id,
       is_default, legacy_default_space, state
     ) VALUES ($1, $2, 'Personal', NULL, '{}'::jsonb, NULL, FALSE, TRUE, 'active')
     RETURNING id`,
    [id, tenant],
  )
  const row = created.rows[0]
  if (row === undefined) throw new Error("legacy default Space creation returned no row")
  return row.id
}

/** Stable structural anchor retained for purged Entry tombstones after tenant identity teardown. */
export async function tenantTombstoneSpaceId(
  tx: Transaction,
  tenant: string,
  options: { readonly tenantLifecycleFenceHeld?: boolean } = {},
): Promise<string> {
  if (!options.tenantLifecycleFenceHeld) {
    await acquireAdvisoryXactLock(tx, ["legacy-default-space", tenant])
  }
  const existing = await tx.query<{ readonly id: string }>(
    `SELECT id FROM collections
      WHERE tenant = $1 AND legacy_default_space = TRUE
        AND state = 'active' AND deleted = FALSE`,
    [tenant],
  )
  const found = existing.rows[0]
  return found === undefined ? insertCompatibilitySpace(tx, tenant) : found.id
}

/** SQL predicate used only by frozen Evo `__default__` filtering. */
export function legacyDefaultSpacePredicate(collectionAlias: string): string {
  return `(
    ${collectionAlias}.legacy_default_space = TRUE
    OR (
      ${collectionAlias}.is_default = TRUE
      AND NOT EXISTS (
        SELECT 1 FROM collections AS legacy_default
         WHERE legacy_default.tenant = ${collectionAlias}.tenant
           AND legacy_default.legacy_default_space = TRUE
           AND legacy_default.state = 'active' AND legacy_default.deleted = FALSE
      )
      AND 1 = (
        SELECT count(*) FROM collections AS owner_default
         WHERE owner_default.tenant = ${collectionAlias}.tenant
           AND owner_default.is_default = TRUE
           AND owner_default.state = 'active' AND owner_default.deleted = FALSE
      )
    )
  )`
}

/** Match a persisted Space reference against the legacy default adapter without using NULL. */
export function legacyDefaultReferencePredicate(reference: string, tenant: string): string {
  return `${reference} IN (
    SELECT legacy_space.id FROM collections AS legacy_space
     WHERE legacy_space.tenant = ${tenant}
       AND legacy_space.state = 'active' AND legacy_space.deleted = FALSE
       AND ${legacyDefaultSpacePredicate("legacy_space")}
  )`
}
