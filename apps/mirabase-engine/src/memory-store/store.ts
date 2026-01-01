import type { Queryable, Transaction } from "@mirabase/database"

import { lockLiveApiKey } from "../access/auth/api-key.js"
import type { AuthContext } from "../access/auth/model.js"
import { authContentNarrowed } from "../access/space-access.js"
import { EngineError } from "../engine-error.js"
import { guardTenantLifecycleWrite } from "../db/tenant-lifecycle-fence.js"
import { acquireAdvisoryXactLock } from "../db/advisory-lock.js"
import {
  AccountMemorySchema,
  AccountMemorySourceSchema,
  type AccountMemory,
  type AccountMemorySource,
} from "./contract.js"

export const ACCOUNT_MEMORY_SOURCE_TYPE = "account_memory"

export type AccountMemoryRow = {
  readonly id: string
  readonly tenant: string
  readonly principal_id: string
  readonly kind: AccountMemory["kind"]
  readonly status: "active" | "candidate" | "rejected" | "forgotten"
  readonly entry_id: string | null
  readonly fact_id: string | null
  readonly claim_id: string | null
  readonly candidate_id: string | null
  readonly provenance: unknown
  readonly value: Record<string, unknown>
  readonly confidence: number
  readonly valid_from: Date | string
  readonly valid_to: Date | string | null
  readonly sensitive: boolean
  readonly superseded_by: string | null
  readonly supersedes_id: string | null
  readonly predecessor_valid_to: Date | string | null
  readonly undo_expires_at: Date | string | null
  readonly forgotten_key: string
  readonly purge_entry_ids: readonly string[]
  readonly idempotency_key: string
  readonly input_hash: string
  readonly created_at: Date | string
  readonly updated_at: Date | string
}

export function memoryNotFound(): EngineError {
  return new EngineError("not_found", 404, "Account memory not found", "memory_id")
}

export function requireAccountOwner(auth: AuthContext): void {
  // The message says which limit applies: a key limited to Spaces or a metadata scope was told "private to its
  // owner", which reads as if someone else owned the memory.
  if (authContentNarrowed(auth)) {
    throw new EngineError("forbidden", 403, "Account memory needs a key without Space or metadata limits; this key can write project memory in its Spaces")
  }
  if (auth.roles.includes("agent")) {
    throw new EngineError("forbidden", 403, "Account memory is private to its owner")
  }
}

/** Recheck the directory under the same lifecycle fence as the write. */
export async function authorizeAccountMemory(tx: Transaction, auth: AuthContext, write: boolean): Promise<void> {
  requireAccountOwner(auth)
  if (write) await guardTenantLifecycleWrite(tx, auth.tenant_id)
  const principal = (
    await tx.query<{ readonly roles: readonly string[]; readonly capabilities: readonly string[] }>(
      "SELECT roles, capabilities FROM principals WHERE tenant = $1 AND id = $2 FOR SHARE",
      [auth.tenant_id, auth.principal_id],
    )
  ).rows[0]
  const capability = write ? "memory:confirm" : "knowledge:read"
  // This reads the principal row. The key's intersection is computed separately: a capability missing from the key does
  // not count even if the principal has it.
  const apiKey = auth.api_key === undefined ? undefined
    : await lockLiveApiKey(tx, auth.tenant_id, auth.principal_id, auth.api_key.key_id)
  if (
    principal === undefined ||
    principal.roles.includes("agent") ||
    !principal.capabilities.includes(capability) ||
    !principal.capabilities.includes("knowledge:read") ||
    (apiKey !== undefined && (!apiKey.capabilities.includes(capability) || !apiKey.capabilities.includes("knowledge:read")))
  ) {
    throw new EngineError("forbidden", 403, "Principal lacks the current account memory capability")
  }
  if (write) await lockAccountMemory(tx, auth.tenant_id, auth.principal_id)
}

export async function lockAccountMemory(tx: Transaction, tenant: string, principal: string): Promise<void> {
  await acquireAdvisoryXactLock(tx, ["account-memory", tenant, principal])
}

export function accountMemorySourceEntryIds(source: AccountMemorySource): readonly string[] {
  return source.kind === "entry"
    ? [source.entry_id]
    : source.kind === "inference" || source.kind === "external_agent"
      ? [...new Set(source.entry_ids)].sort()
      : []
}

/** Own sources may span Spaces; a shared reader cannot turn another person's data into personal memory. */
export async function lockMemorySources(
  tx: Transaction,
  auth: AuthContext,
  source: AccountMemorySource,
): Promise<void> {
  const ids = accountMemorySourceEntryIds(source)
  if (ids.length === 0) return
  const spaces = (
    await tx.query<{ readonly collection_id: string }>(
      `SELECT DISTINCT collection_id FROM entries WHERE tenant = $1 AND id = ANY($2::text[])
      ORDER BY collection_id`,
      [auth.tenant_id, ids],
    )
  ).rows.map((row) => row.collection_id)
  if (spaces.length > 0)
    await tx.query("SELECT id FROM collections WHERE tenant = $1 AND id = ANY($2::text[]) ORDER BY id FOR UPDATE", [
      auth.tenant_id,
      spaces,
    ])
  const rows = (
    await tx
      .query<{ readonly id: string }>(
        `SELECT e.id FROM entries e JOIN collections space ON space.tenant = e.tenant AND space.id = e.collection_id
      WHERE e.tenant = $1 AND e.id = ANY($2::text[]) AND e.deleted = FALSE
        AND space.deleted = FALSE AND space.state = 'active' AND space.owner_principal_id = $3
        AND (e.source_type <> 'account_memory' OR EXISTS (
          SELECT 1 FROM account_memory_items m
            JOIN claims source_claim ON source_claim.id=m.claim_id AND source_claim.tenant=m.tenant
            WHERE m.tenant = e.tenant AND m.principal_id = $3
            AND m.entry_id = e.id AND m.status = 'active' AND m.superseded_by IS NULL
            AND source_claim.recorded_to IS NULL
            AND (source_claim.valid_from IS NULL OR source_claim.valid_from <= now())
            AND (source_claim.valid_to IS NULL OR source_claim.valid_to > now())
            AND ${liveMemorySourcesPredicate("m", "$3")}
        ))
      ORDER BY e.id FOR SHARE OF e NOWAIT`,
        [auth.tenant_id, ids, auth.principal_id],
      )
      .catch((error: unknown) => {
        if (typeof error === "object" && error !== null && "code" in error && error.code === "55P03") {
          throw new EngineError(
            "conflict",
            409,
            "Memory source is busy; retry after the current write completes",
            "source",
          )
        }
        throw error
      })
  ).rows
  if (rows.length !== ids.length) throw new EngineError("not_found", 404, "Memory source not found", "source")
  const quoted = (
    await tx.query<{ readonly present: boolean }>(
      `SELECT EXISTS (
      SELECT 1 FROM entries e JOIN documents doc ON doc.version_id = e.latest_version_id
       WHERE e.tenant = $1 AND e.id = ANY($2::text[]) AND position($3 in doc.content) > 0
      UNION ALL
      SELECT 1 FROM account_memory_items m JOIN observations o ON o.entry_id = m.entry_id AND o.tenant = m.tenant
       WHERE m.tenant = $1 AND m.principal_id = $4 AND m.entry_id = ANY($2::text[])
         AND m.status = 'active' AND position($3 in o.quote) > 0
    ) AS present`,
      [auth.tenant_id, ids, source.quote, auth.principal_id],
    )
  ).rows[0]?.present
  if (!quoted)
    throw new EngineError(
      "validation_error",
      422,
      "Source quote must occur in the current source evidence",
      "source.quote",
    )
}

/** This predicate is evaluated with the text read, so lost source ownership never serves stale memory. */
function memorySourceIdsExpression(alias: string): string {
  return `CASE
    WHEN ${alias}.provenance->>'kind' = 'entry' THEN jsonb_build_array(${alias}.provenance->>'entry_id')
    WHEN ${alias}.provenance->>'kind' IN ('inference', 'external_agent') THEN ${alias}.provenance->'entry_ids'
    ELSE '[]'::jsonb END`
}

function memorySourceClosureCte(sourceIds: string, tenant: string, principal: string): string {
  return `WITH RECURSIVE memory_source_ids(entry_id) AS (
      SELECT origin_id FROM jsonb_array_elements_text(${sourceIds}) origin_id
      UNION
      SELECT next_id FROM memory_source_ids prior
        JOIN account_memory_items source_memory ON source_memory.tenant=${tenant}
          AND source_memory.principal_id=${principal} AND source_memory.entry_id=prior.entry_id
        CROSS JOIN LATERAL jsonb_array_elements_text(${memorySourceIdsExpression("source_memory")}) next_id
    )`
}

export async function accountMemorySourceReferencesEntry(
  tx: Transaction,
  auth: AuthContext,
  source: AccountMemorySource,
  entryId: string,
): Promise<boolean> {
  const ids = accountMemorySourceEntryIds(source)
  if (ids.length === 0) return false
  return (
    (
      await tx.query<{ readonly present: boolean }>(
        `SELECT EXISTS (${memorySourceClosureCte("$3::jsonb", "$1", "$2")}
      SELECT 1 FROM memory_source_ids WHERE entry_id=$4) AS present`,
        [auth.tenant_id, auth.principal_id, JSON.stringify(ids), entryId],
      )
    ).rows[0]?.present === true
  )
}

export function liveMemorySourcesPredicate(alias: string, principalPlaceholder: string): string {
  return `NOT EXISTS (
    ${memorySourceClosureCte(memorySourceIdsExpression(alias), `${alias}.tenant`, principalPlaceholder)}
    SELECT 1 FROM memory_source_ids source_id
    LEFT JOIN entries source_entry ON source_entry.id = source_id.entry_id AND source_entry.tenant = ${alias}.tenant
    LEFT JOIN collections source_space ON source_space.id = source_entry.collection_id AND source_space.tenant = ${alias}.tenant
    LEFT JOIN account_memory_items source_item ON source_item.entry_id=source_entry.id
      AND source_item.tenant=${alias}.tenant AND source_item.principal_id=${principalPlaceholder}
    LEFT JOIN claims source_claim ON source_claim.id=source_item.claim_id AND source_claim.tenant=${alias}.tenant
    WHERE source_entry.id IS NULL OR source_entry.deleted = TRUE OR source_space.deleted = TRUE
      OR source_space.state <> 'active' OR source_space.owner_principal_id IS DISTINCT FROM ${principalPlaceholder}
      OR (source_entry.source_type='account_memory' AND (
        source_item.id IS NULL OR source_item.status<>'active' OR source_item.superseded_by IS NOT NULL
        OR source_claim.id IS NULL OR source_claim.recorded_to IS NOT NULL
        OR source_claim.valid_from > now() OR source_claim.valid_to <= now()
      ))
  )`
}

export function iso(value: string | Date): string {
  return new Date(value).toISOString()
}

type ReadRow = AccountMemoryRow & {
  readonly text: string
  readonly claim_valid_from: Date | string | null
  readonly claim_valid_to: Date | string | null
}

export async function readMemoryView(db: Queryable, auth: AuthContext, id: string): Promise<AccountMemory> {
  const row = (
    await db.query<ReadRow>(
      `SELECT m.*, CASE WHEN m.status = 'active' THEN f.statement ELSE candidate.content END AS text,
            c.valid_from AS claim_valid_from, c.valid_to AS claim_valid_to
       FROM account_memory_items m
       LEFT JOIN facts f ON f.id = m.fact_id AND f.tenant = m.tenant
       LEFT JOIN claims c ON c.id = m.claim_id AND c.tenant = m.tenant
       LEFT JOIN entries e ON e.id = m.entry_id AND e.tenant = m.tenant
       LEFT JOIN memory_candidates candidate ON candidate.id = m.candidate_id AND candidate.tenant = m.tenant
      WHERE m.tenant = $1 AND m.principal_id = $2 AND (m.id = $3 OR m.entry_id = $3) AND m.status <> 'forgotten'
        AND (m.status <> 'active' OR (f.id IS NOT NULL AND c.id IS NOT NULL AND e.deleted = FALSE))
        AND ${liveMemorySourcesPredicate("m", "$2")}`,
      [auth.tenant_id, auth.principal_id, id],
    )
  ).rows[0]
  if (row === undefined || typeof row.text !== "string") throw memoryNotFound()
  return AccountMemorySchema.parse({
    memory_id: row.id,
    claim_id: row.claim_id,
    entry_id: row.entry_id,
    candidate_id: row.candidate_id,
    kind: row.kind,
    text: row.text,
    value: row.value,
    status: row.status,
    source: AccountMemorySourceSchema.parse(row.provenance),
    valid_from: iso(row.claim_valid_from ?? row.valid_from),
    valid_to:
      row.status === "active"
        ? row.claim_valid_to === null
          ? null
          : iso(row.claim_valid_to)
        : row.valid_to === null
          ? null
          : iso(row.valid_to),
    recorded_at: iso(row.created_at),
    confidence: row.confidence,
    superseded_by: row.superseded_by,
    undo_expires_at: row.undo_expires_at === null ? null : iso(row.undo_expires_at),
    sensitive: row.sensitive,
  })
}

export async function memoryRow(tx: Queryable, auth: AuthContext, id: string): Promise<AccountMemoryRow> {
  const row = (
    await tx.query<AccountMemoryRow>(
      "SELECT * FROM account_memory_items WHERE tenant = $1 AND principal_id = $2 AND id = $3",
      [auth.tenant_id, auth.principal_id, id],
    )
  ).rows[0]
  if (row === undefined) throw memoryNotFound()
  return row
}

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`
  if (typeof value === "object" && value !== null) {
    return `{${Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
      .join(",")}}`
  }
  return JSON.stringify(value) ?? "null"
}
