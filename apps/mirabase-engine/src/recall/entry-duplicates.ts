import type { Queryable } from "@mirabase/database"

import { MAX_DUPLICATE_OF } from "../contracts/context-contract.js"
import { entrySpaceAccessPredicate, type SpaceAccessMode } from "../access/space-access.js"
import { agentMemoryVisibilitySql, contextContentKindsSql } from "../entries/agent-memory-policy.js"
import { DOCUMENT_ATTACHMENT_SOURCE_TYPE } from "../entries/source-types.js"

/** Marker of this statement: the parity tests recognise it by this marker. */
export const ENTRY_DUPLICATES_MARK = "/* entry-duplicates */"

export type DuplicateSeed = { readonly entryId: string; readonly versionId: string }
export type EntryDuplicates = { readonly versionId: string; readonly duplicateOf: readonly string[] }

/**
 * Who reads: the inputs of the same access predicate as the text re-check of this pack (`queryDurableChunks` in
 * `recall-authority.ts`).
 */
export type DuplicateReader = {
  readonly tenantId: string
  readonly principalId: string
  readonly spaceAccessMode: SpaceAccessMode
  readonly agentGrantId?: string
  /** Spaces this request may read. A twin must also be in the seed's Space. */
  readonly spaceIds: readonly string[]
}

/**
 * The `duplicate` flag of the context pack: which other entries in the same Space have a current version byte-for-byte
 * identical to each seed entry's current version (equal `versions.original_sha256`), **counting only entries the caller
 * can read**. Semantics and trade-offs: `docs/duplicate-flag.md`.
 *
 * - One statement per pack, using `versions_original_sha256_ix`, not one per hit; seeds with the same bytes in the same
 *   Space are looked up once. The index has no tenant column: when a byte string has many copies in other tenants, all
 *   of them are scanned (each passes row-level security and joins the entry by primary key), and the cost grows with
 *   them.
 * - Twins are compared by `current_version_id` (the version retrieval uses), the same version as the pack's passages; a
 *   twin with newer content still processing counts by its older version.
 * - Seeds and twins pass the same read predicates: the Space ACL and status, the key's Space narrowing, the member's
 *   read root, the key's metadata scope (all in `entrySpaceAccessPredicate`, ACL read on the spot), plus the visibility
 *   of agent-private memories. **Filter first, then take the first few**: unreadable entries must not take slots, or
 *   "one fewer" would itself reveal them.
 * - Only ordinary passages (not memories, agent profiles or document attachments), knowledge layer, not deleted (in the
 *   trash or purge requested counts as deleted), current version published. Content on branches is not in `versions`
 *   and does not take part.
 * - A seed that is not the current version (the pack holds an older version's passage) is not flagged: the flag is
 *   about the entry's content now.
 */
export async function readEntryDuplicates(
  db: Queryable,
  reader: DuplicateReader,
  seeds: readonly DuplicateSeed[],
): Promise<ReadonlyMap<string, EntryDuplicates>> {
  const unique = [...new Map(seeds.map((seed) => [seed.entryId, seed])).values()]
  if (unique.length === 0 || reader.spaceIds.length === 0) return new Map()
  const params: unknown[] = [reader.tenantId, unique.map((seed) => seed.entryId), unique.map((seed) => seed.versionId), [...reader.spaceIds]]
  const principal = `$${params.push(reader.principalId)}`
  const readable = (alias: string): string => [
    `${alias}.tenant = $1`,
    `${alias}.collection_id = ANY($4::text[])`,
    `${alias}.deleted = FALSE`,
    `${alias}.tier = 'knowledge'`,
    `${alias}.source_type <> '${DOCUMENT_ATTACHMENT_SOURCE_TYPE}'`,
    contextContentKindsSql(alias),
    agentMemoryVisibilitySql(alias, params, reader.principalId, reader.agentGrantId),
    entrySpaceAccessPredicate(alias, principal, reader.spaceAccessMode),
  ].join("\n        AND ")
  const seedReadable = readable("seed")
  const twinReadable = readable("twin")
  // One lookup per group (same Space, same bytes): every seed of the group removes itself, so one more is fetched.
  const limit = `$${params.push(MAX_DUPLICATE_OF + 1)}`
  const rows = await db.query<{ readonly entry_id: string; readonly version_id: string; readonly ids: readonly string[] }>(
    `${ENTRY_DUPLICATES_MARK}
    WITH seeds AS (
      SELECT seed.id AS entry_id, seed.current_version_id AS version_id, seed.collection_id, sv.original_sha256 AS sha
        FROM unnest($2::text[], $3::text[]) AS requested(entry_id, version_id)
        JOIN entries seed ON seed.id = requested.entry_id AND seed.current_version_id = requested.version_id
        JOIN versions sv ON sv.id = seed.current_version_id AND sv.entry_id = seed.id
       WHERE sv.original_sha256 IS NOT NULL AND sv.status = 'published'
        AND ${seedReadable}
    ), groups AS (
      SELECT DISTINCT collection_id, sha FROM seeds
    ), found AS (
      SELECT groups.collection_id, groups.sha, copies.ids
        FROM groups
        CROSS JOIN LATERAL (
          SELECT array_agg(copy.id ORDER BY copy.created_at, copy.id) AS ids
            FROM (
              SELECT twin.id, twin.created_at
                FROM versions tv
                JOIN entries twin ON twin.id = tv.entry_id AND twin.current_version_id = tv.id
               WHERE tv.original_sha256 = groups.sha AND tv.status = 'published'
                 AND twin.collection_id = groups.collection_id
                 AND ${twinReadable}
               ORDER BY twin.created_at, twin.id
               LIMIT ${limit}
            ) copy
        ) copies
    )
    SELECT seeds.entry_id, seeds.version_id, found.ids
      FROM seeds JOIN found ON found.collection_id = seeds.collection_id AND found.sha = seeds.sha
     WHERE found.ids IS NOT NULL`,
    params,
  )
  const duplicates = new Map<string, EntryDuplicates>()
  for (const row of rows.rows) {
    const others = row.ids.filter((id) => id !== row.entry_id).slice(0, MAX_DUPLICATE_OF)
    if (others.length > 0) duplicates.set(row.entry_id, { versionId: row.version_id, duplicateOf: others })
  }
  return duplicates
}
