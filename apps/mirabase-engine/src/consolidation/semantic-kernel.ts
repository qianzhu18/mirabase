import { createHash } from "node:crypto"

import type { Transaction } from "@mirabase/database"
import { runAcrossAllTenants } from "@mirabase/database"

import { publishClaimLink } from "./claim-links.js"
import type { Engine } from "../engine.js"
import { withEngineTenant } from "../engine.js"
import {
  CLAIM_EXPLICITNESS,
  CLAIM_MODALITIES,
  CLAIM_POLARITIES,
  type MemoryFactInput,
  type MemoryFactLifecycleStatus,
} from "../memory-model/facts.js"
import { hashParts } from "../processing/lineage-hash.js"

// Dual-write layer of the semantic kernel: derives Observations, Claims and evidence edges from live fact projections
// and commits them in the same transaction as the fact.
//
// Boundaries:
// - The current extractor does not produce polarity, modality or explicitness, so derived Claims are always
//   `typing='untyped'`. Participation is never presented as an explicit assertion.
// - Without a resolvable raw citation (a `rawEventId` that matches an entry that is not deleted) there is no Claim:
//   similarity, model confidence and paraphrase are not evidence. Such a fact is still stored and recalled; it just
//   does not enter the semantic kernel.
// - Recorded time is closed only by a later revision: when the statement, kind or `validFrom` of a fact changes, the
//   old Claim gets `recorded_to` and a new row opens; replaying identical content is an idempotent no-op. A recurrence
//   A→B→A gets ids distinguished by an occurrence number, and no historical interval is changed.
// - A fact projection whose status becomes 'deleted' or 'superseded' is logically no longer served: its open Claim is
//   closed, not physically removed (that is the job of purge).
export const SEMANTIC_KERNEL_ACTIVITY = "legacy-fact-claim-derivation@1"

export function semanticQuoteHash(quote: string): string {
  return createHash("sha256").update(quote, "utf8").digest("hex")
}

// The type dimensions must be part of the content hash. Consolidation resubmits the same facts repeatedly; if the hash
// covered only statement, kind and `validFrom`, a claim first stored untyped would keep matching the unchanged-content
// branch after the extractor starts supplying types and would stay untyped forever. Likewise a correction from
// participated_in to led with the same wording would be dropped silently.
//
// A changed type dimension is a changed assertion and takes the usual path: close the old claim, open a new revision,
// with history kept through `recorded_to`. Facts without type dimensions hash as before, so no needless revisions
// appear.
export function claimContentHash(fact: MemoryFactInput): string {
  const typed = typedClaimFields(fact)
  return hashParts([
    fact.statement,
    fact.kind ?? "summary",
    fact.validFrom ?? "",
    typed?.predicate ?? "",
    typed?.polarity ?? "",
    typed?.modality ?? "",
    typed?.explicitness ?? "",
  ])
}

export function stableObservationId(tenant: string, entryId: string, quoteHash: string | null): string {
  return `obs_${hashParts([tenant, entryId, quoteHash ?? ""]).slice(0, 32)}`
}

export type TypedClaimFields = {
  readonly predicate: string
  readonly polarity: string
  readonly modality: string
  readonly explicitness: string
}

// Lenient input, for the same reason as the adjacent `factSources`: `/v1/consolidations` accepts the body as `facts as
// never`, so `MemoryFactInput` holds only at compile time and any shape can arrive at run time. Throwing here would
// roll back the fact upserts already written in the same transaction, turning a malformed payload from one missing
// projection into the loss of the whole batch.
//
// The fields are narrowed here, and enum members must be validated too: `claims` has CHECK constraints on polarity,
// modality and explicitness, so a value such as `polarity:"maybe"` would also fail the whole batch inside the
// transaction. Anything unrecognized counts as absent and falls back to untyped; nothing is written partially.
export function typedClaimFields(fact: MemoryFactInput): TypedClaimFields | undefined {
  const predicate: unknown = fact.predicate
  if (typeof predicate !== "object" || predicate === null || Array.isArray(predicate)) return undefined
  const name: unknown = (predicate as { readonly name?: unknown }).name
  if (typeof name !== "string" || name.trim() === "") return undefined
  const polarity: unknown = fact.polarity
  const modality: unknown = fact.modality
  const explicitness: unknown = fact.explicitness
  if (!includesValue(CLAIM_POLARITIES, polarity)) return undefined
  if (!includesValue(CLAIM_MODALITIES, modality)) return undefined
  if (!includesValue(CLAIM_EXPLICITNESS, explicitness)) return undefined
  return { predicate: JSON.stringify(fact.predicate), polarity, modality, explicitness }
}

function includesValue(allowed: readonly string[], value: unknown): value is string {
  return typeof value === "string" && allowed.includes(value)
}

export function stableClaimId(
  tenant: string,
  factId: string,
  contentHash: string,
  occurrence: number,
): string {
  return `claim_${hashParts([tenant, factId, contentHash, occurrence]).slice(0, 32)}`
}

type ResolvedEntry = {
  readonly id: string
  readonly occurred_at: string | null
  readonly created_at: string
  readonly content_role: string | null
}

type ExistingClaimRow = {
  readonly id: string
  readonly source_fact_id: string
  readonly content_hash: string
  readonly recorded_to: string | null
}

type DerivedObservation = {
  readonly id: string
  readonly entryId: string
  readonly quote: string | null
  readonly quoteHash: string | null
  readonly observedAt: string | null
  readonly contentRole: string | null
}

// Lenient input: `/v1/consolidations` does not validate sources (`facts as never`), and old JSONB rows may hold
// non-arrays or null elements. Throwing here would roll back the fact upserts already written in the same transaction,
// so the derivation layer narrows the value itself: unrecognized sources count as absent.
function factSources(fact: MemoryFactInput): readonly { rawEventId?: string; quote?: string }[] {
  const sources: unknown = fact.sources
  if (!Array.isArray(sources)) return []
  return sources.filter(
    (source): source is { rawEventId?: string; quote?: string } =>
      typeof source === "object" && source !== null,
  )
}

function deriveObservations(
  tenant: string,
  fact: MemoryFactInput,
  entries: ReadonlyMap<string, ResolvedEntry>,
): readonly DerivedObservation[] {
  const derived = new Map<string, DerivedObservation>()
  for (const source of factSources(fact)) {
    if (typeof source.rawEventId !== "string") continue
    const entry = entries.get(source.rawEventId)
    if (entry === undefined) continue
    const quote = typeof source.quote !== "string" || source.quote === "" ? null : source.quote
    const quoteHash = quote === null ? null : semanticQuoteHash(quote)
    const id = stableObservationId(tenant, entry.id, quoteHash)
    if (derived.has(id)) continue
    derived.set(id, {
      id,
      entryId: entry.id,
      quote,
      quoteHash,
      observedAt: entry.occurred_at ?? entry.created_at,
      contentRole: entry.content_role,
    })
  }
  return [...derived.values()]
}

async function closeClaim(tx: Transaction, tenant: string, claimId: string): Promise<void> {
  await tx.query(
    "UPDATE claims SET recorded_to = now() WHERE id = $1 AND tenant = $2 AND recorded_to IS NULL",
    [claimId, tenant],
  )
}

// Must run in the same transaction in which the fact projections were upserted. Slow work such as embedding stays
// outside the transaction; only deterministic reads and writes happen here.
export async function dualWriteSemanticKernel(
  tx: Transaction,
  tenant: string,
  facts: readonly MemoryFactInput[],
): Promise<void> {
  if (facts.length === 0) return
  // Within a batch the last fact with an id wins, as in the upsert of the `facts` table.
  const byId = new Map(facts.map((fact) => [fact.id, fact]))

  // `FOR UPDATE` serializes claim derivation for this batch of facts. The claims are read below without locks and claim
  // ids are computed from the occurrence counts read; without this lock two concurrent derivations would read the same
  // snapshot, and identical content would collide on the primary key while different content would open two rows with
  // `recorded_to IS NULL` and violate `claims_fact_open_uq`. Either failure rolls back the whole fact upsert, because
  // `ingestFacts` shares the transaction.
  //
  // The lock is on `facts`, not `claims`: a claim is a projection of a fact and the fact row always exists, while on
  // the first derivation there is no claim row to lock.
  //
  // Do not remove `ORDER BY id`: LockRows sits above Sort, so rows are locked in sorted order. For overlapping batches
  // the common ascending order is what prevents a deadlock; the callers' upsert loops use the same order
  // (`evo-facts.ts`, `episode-relation-storage.ts`).
  const lockedFacts = await tx.query<{ readonly id: string; readonly status: MemoryFactLifecycleStatus }>(
    "SELECT id,status FROM facts WHERE tenant = $1 AND id = ANY($2::text[]) ORDER BY id FOR UPDATE",
    [tenant, [...byId.keys()]],
  )
  // Startup backfill reads its batch before entering this transaction. A later
  // supersession can close a claim while that batch waits for the fact lock;
  // use the now-locked authoritative lifecycle rather than stale batch input.
  const statusByFact = new Map(lockedFacts.rows.map((row) => [row.id, row.status]))

  const rawEventIds = [...new Set(
    [...byId.values()].flatMap((fact) =>
      factSources(fact).flatMap((source) =>
        typeof source.rawEventId === "string" ? [source.rawEventId] : [],
      ),
    ),
  )]

  const entryRows = rawEventIds.length === 0
    ? { rows: [] as ResolvedEntry[] }
    : await tx.query<ResolvedEntry>(
      `SELECT e.id, e.occurred_at, e.created_at, t.content_role
         FROM entries e
         LEFT JOIN event_tags t ON t.tenant = e.tenant AND t.entry_id = e.id
        WHERE e.tenant = $1 AND e.id = ANY($2::text[]) AND e.deleted = FALSE`,
      [tenant, rawEventIds],
    )
  const entries = new Map(entryRows.rows.map((row) => [row.id, row]))

  const claimRows = await tx.query<ExistingClaimRow>(
    `SELECT id, source_fact_id, content_hash, recorded_to
       FROM claims
      WHERE tenant = $1 AND source_fact_id = ANY($2::text[])`,
    [tenant, [...byId.keys()]],
  )
  const openByFact = new Map<string, ExistingClaimRow>()
  // `fact.id` is an arbitrary string, so plain concatenation would be ambiguous; `hashParts` frames each part with its
  // length.
  const occurrenceKey = (factId: string, contentHash: string): string => hashParts([factId, contentHash])
  const occurrenceByFactContent = new Map<string, number>()
  for (const row of claimRows.rows) {
    if (row.recorded_to === null) openByFact.set(row.source_fact_id, row)
    const key = occurrenceKey(row.source_fact_id, row.content_hash)
    occurrenceByFactContent.set(key, (occurrenceByFactContent.get(key) ?? 0) + 1)
  }

  // Idempotent replay is the hot path, since consolidation resubmits the same facts repeatedly: the evidence edges of
  // open claims are fetched first, and when the derived set is unchanged the write is skipped instead of deleting and
  // reinserting.
  const openClaimIds = [...openByFact.values()].map((row) => row.id)
  const evidenceRows = openClaimIds.length === 0
    ? { rows: [] as { readonly claim_id: string; readonly observation_id: string }[] }
    : await tx.query<{ readonly claim_id: string; readonly observation_id: string }>(
      `SELECT claim_id, observation_id FROM claim_evidence
        WHERE tenant = $1 AND claim_id = ANY($2::text[])`,
      [tenant, openClaimIds],
    )
  const evidenceByClaim = new Map<string, Set<string>>()
  for (const row of evidenceRows.rows) {
    const set = evidenceByClaim.get(row.claim_id) ?? new Set<string>()
    set.add(row.observation_id)
    evidenceByClaim.set(row.claim_id, set)
  }

  for (const fact of byId.values()) {
    const openClaim = openByFact.get(fact.id)
    const status = statusByFact.get(fact.id) ?? fact.status ?? "active"
    if (status === "deleted" || status === "superseded") {
      if (openClaim !== undefined) await closeClaim(tx, tenant, openClaim.id)
      continue
    }
    const observations = deriveObservations(tenant, fact, entries)
    if (observations.length === 0) {
      if (openClaim !== undefined) await closeClaim(tx, tenant, openClaim.id)
      continue
    }
    const contentHash = claimContentHash(fact)
    let claimId: string
    if (openClaim !== undefined && openClaim.content_hash === contentHash) {
      claimId = openClaim.id
      const existing = evidenceByClaim.get(claimId) ?? new Set<string>()
      if (
        existing.size === observations.length
        && observations.every((observation) => existing.has(observation.id))
      ) {
        continue
      }
    } else {
      if (openClaim !== undefined) await closeClaim(tx, tenant, openClaim.id)
      claimId = stableClaimId(
        tenant,
        fact.id,
        contentHash,
        occurrenceByFactContent.get(occurrenceKey(fact.id, contentHash)) ?? 0,
      )
      // Typed and untyped are all or nothing: two CHECK constraints on `claims` require all four typed fields to be
      // present or all four to be empty. Typed fields are written only when the extractor supplies all four dimensions;
      // if any is missing the claim falls back to untyped and nothing is filled in here. An inferred role must never be
      // stored as an explicit assertion.
      const typed = typedClaimFields(fact)
      await tx.query(
        `INSERT INTO claims (
           id, tenant, source_fact_id, statement, content_hash, typing,
           predicate, polarity, modality, explicitness,
           valid_from, extraction_activity
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
        [
          claimId,
          tenant,
          fact.id,
          fact.statement,
          contentHash,
          typed === undefined ? "untyped" : "typed",
          typed?.predicate ?? null,
          typed?.polarity ?? null,
          typed?.modality ?? null,
          typed?.explicitness ?? null,
          fact.validFrom ?? null,
          SEMANTIC_KERNEL_ACTIVITY,
        ],
      )
      // The revision chain of one fact is a deterministically grounded `updates` edge: the new claim updates the old
      // one, with the shared `source_fact_id` as evidence.
      if (openClaim !== undefined) {
        await publishClaimLink(tx, tenant, {
          kind: "updates",
          subjectClaimId: claimId,
          objectClaimId: openClaim.id,
          rule: "fact-revision@1",
          evidence: { sourceFactId: fact.id },
        })
      }
    }
    // Evidence edges are replaced by the current derived set: the identity of a Claim is its proposition, and its
    // evidence follows the sources.
    await tx.query("DELETE FROM claim_evidence WHERE claim_id = $1 AND tenant = $2", [claimId, tenant])
    for (const observation of observations) {
      await tx.query(
        `INSERT INTO observations (
           id, tenant, entry_id, quote, quote_hash, content_role, observed_at, extraction_activity
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (id) DO NOTHING`,
        [
          observation.id,
          tenant,
          observation.entryId,
          observation.quote,
          observation.quoteHash,
          observation.contentRole,
          observation.observedAt,
          SEMANTIC_KERNEL_ACTIVITY,
        ],
      )
      await tx.query(
        `INSERT INTO claim_evidence (claim_id, observation_id, tenant)
         VALUES ($1, $2, $3)
         ON CONFLICT DO NOTHING`,
        [claimId, observation.id, tenant],
      )
    }
  }
}

type BackfillFactRow = {
  readonly id: string
  readonly kind: string
  readonly statement: string
  readonly status: MemoryFactLifecycleStatus
  readonly valid_from: string | null
  readonly sources: readonly { readonly rawEventId?: string; readonly quote?: string }[] | null
  readonly created_at: string
}

export const BACKFILL_CURSOR_KEY_PREFIX = "semantic-kernel-backfill:"

type BackfillCursor = { readonly createdAt: string; readonly id: string }

async function loadBackfillCursor(engine: Engine): Promise<BackfillCursor | undefined> {
  const stored = await engine.db.query<{ readonly value: string }>(
    "SELECT value FROM meta WHERE key = $1",
    [`${BACKFILL_CURSOR_KEY_PREFIX}${engine.tenant}`],
  )
  const value = stored.rows[0]?.value
  if (value === undefined) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(value)
  } catch (error) {
    // A corrupt cursor counts as absent: the backfill is idempotent, so scanning from the start is only slower.
    if (error instanceof SyntaxError) return undefined
    throw error
  }
  if (
    typeof parsed !== "object" || parsed === null
    || !("createdAt" in parsed) || typeof parsed.createdAt !== "string"
    || !("id" in parsed) || typeof parsed.id !== "string"
  ) return undefined

  // Validated with PostgreSQL's own input rules so that a bad date cannot abort the backfill in the later
  // `::timestamptz` cast. It is not converted to a JS `Date`: the microsecond precision of a valid cursor must be kept.
  // Database failures are still thrown to the caller.
  const valid = await engine.db.query<{ readonly valid: boolean }>(
    "SELECT pg_input_is_valid($1, 'timestamp with time zone') AS valid",
    [parsed.createdAt],
  )
  return valid.rows[0]?.valid ? { createdAt: parsed.createdAt, id: parsed.id } : undefined
}

async function saveBackfillCursor(engine: Engine, cursor: BackfillCursor): Promise<void> {
  await engine.db.query(
    "INSERT INTO meta (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = $2",
    [`${BACKFILL_CURSOR_KEY_PREFIX}${engine.tenant}`, JSON.stringify(cursor)],
  )
}

// Backfill of a rebuildable projection: facts stored before the dual write existed and facts written directly have no
// Claims, and startup fills them in with a keyset cursor. The cursor is persisted in `meta`, so facts that can never
// yield a Claim are not scanned again at every restart; newer facts are covered by the dual write in `ingestFacts`, and
// only rows with a later `created_at` follow the cursor. Derivation is deterministic and idempotent, so a scan from the
// start after a corrupt cursor is harmless.
export async function backfillSemanticKernel(engine: Engine, batchSize = 64): Promise<number> {
  // The backfill runs tenant by tenant. The process engine's tenant (on a cloud worker the fallback `tenant_local`)
  // does not see the facts of real tenants. The tenants that have facts are listed across tenants first (a background
  // full scan, a legitimate use of `runAcrossAllTenants`), then each is filled in through its own view; the cursor is
  // keyed by tenant.
  const tenants = await runAcrossAllTenants("semantic-kernel-backfill-scan", () =>
    engine.db.query<{ readonly tenant: string }>(
      "SELECT DISTINCT tenant FROM facts WHERE status NOT IN ('deleted','superseded') ORDER BY tenant",
    ))
  let total = 0
  for (const { tenant } of tenants.rows) {
    total += await backfillSemanticKernelForTenant(withEngineTenant(engine, tenant), batchSize)
  }
  return total
}

async function backfillSemanticKernelForTenant(engine: Engine, batchSize: number): Promise<number> {
  let total = 0
  let cursor = await loadBackfillCursor(engine)
  for (;;) {
    const stale = await engine.db.query<BackfillFactRow>(
      // `created_at` must be read as text. The driver parses timestamptz into a JS `Date` with millisecond precision,
      // while PostgreSQL's `now()` has microseconds; a cursor that lost them would never exclude the last row in
      // `(created_at, id) > cursor`, and the batch loop would not end. `::text` keeps full precision and
      // `$2::timestamptz` parses it back unchanged.
      `SELECT id, kind, statement, status, valid_from, sources, created_at::text AS created_at
         FROM facts
        WHERE tenant = $1 AND status NOT IN ('deleted','superseded')
          AND NOT EXISTS (
            SELECT 1 FROM claims c
             WHERE c.tenant = $1 AND c.source_fact_id = facts.id AND c.recorded_to IS NULL
          )
          AND ($2::timestamptz IS NULL OR (created_at, id) > ($2::timestamptz, $3::text))
        ORDER BY created_at, id
        LIMIT $4`,
      [engine.tenant, cursor?.createdAt ?? null, cursor?.id ?? "", batchSize],
    )
    if (stale.rows.length === 0) return total
    const facts = stale.rows.map((row): MemoryFactInput => ({
      id: row.id,
      kind: row.kind,
      statement: row.statement,
      status: row.status,
      ...(row.valid_from === null ? {} : { validFrom: row.valid_from }),
      ...(row.sources === null ? {} : { sources: row.sources }),
    }))
    await engine.db.transaction((tx) => dualWriteSemanticKernel(tx, engine.tenant, facts))
    total += stale.rows.length
    const last = stale.rows[stale.rows.length - 1]
    if (last === undefined) return total
    cursor = { createdAt: last.created_at, id: last.id }
    await saveBackfillCursor(engine, cursor)
  }
}
