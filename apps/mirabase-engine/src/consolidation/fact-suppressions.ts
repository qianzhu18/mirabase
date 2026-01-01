import type { Queryable, Transaction } from "@mirabase/database"

import { advisoryLockKey } from "../db/advisory-lock.js"
import type { Engine } from "../engine.js"
import type { MemoryFactInput } from "../memory-model/facts.js"

/**
 * Distilled facts that were forgotten or corrected must not come back. `fact_suppressions` records the sentence, not a
 * row: fact rows are retired and rebuilt with new versions, restores and Space changes, and only the fingerprint of the
 * sentence survives those.
 *
 * One forget writes two scopes:
 *
 * - `space:<id>` (`space:<id>:agent:<id>` for an agent's private memory): the same sentence distilled from another
 *   source in the same Space also counts as a return. Private memory has its own scope; otherwise an agent forgetting
 *   its own sentence would block the same sentence written by others.
 * - `entry:<id>`: follows the entry and survives a Space change. It also records the fingerprint of the quote: the
 *   model's wording varies between distillations, while the quote is verbatim text and usually stays the same. The
 *   quote is not recorded in the Space scope: another file quoting the same sentence does not necessarily mean the same
 *   thing.
 *
 * Storing facts takes a shared lock and forgetting an exclusive lock, both on the Space scope. A distillation round
 * trip can be long, and no forget may slip in between reading "no suppression" and the commit; otherwise the sentence
 * would survive through another entry after the forget had already swept its siblings.
 */

type SuppressionEntry = {
  readonly id: string
  readonly collection_id: string | null
  readonly memory_scope: string | null
}

export type SuppressionScopes = { readonly shared: string; readonly entry: string }

const SUPPRESSION_DOMAIN = "fact-suppression"

export function isPrivateMemoryScope(memoryScope: string | null): boolean {
  return memoryScope !== null && memoryScope !== "project"
}

export function suppressionScopes(entry: SuppressionEntry): SuppressionScopes {
  const space = `space:${entry.collection_id ?? ""}`
  return {
    shared: isPrivateMemoryScope(entry.memory_scope) ? `${space}:${entry.memory_scope ?? ""}` : space,
    entry: `entry:${entry.id}`,
  }
}

function scopeLockKey(tenant: string, scope: string): string {
  return advisoryLockKey([SUPPRESSION_DOMAIN, tenant, scope])
}

export async function lockSuppressionScopeShared(engine: Engine, scope: string): Promise<void> {
  await engine.db.query("SELECT pg_advisory_xact_lock_shared($1::bigint)", [scopeLockKey(engine.tenant, scope)])
}

export async function lockSuppressionScopeExclusive(engine: Engine, scope: string): Promise<void> {
  await engine.db.query("SELECT pg_advisory_xact_lock($1::bigint)", [scopeLockKey(engine.tenant, scope)])
}

/**
 * The same exclusive lock for callers that hold only a transaction handle and no engine view (the dreaming commit and
 * its undo). `tenant` is the tenant of the transaction: the lock key is bit-identical to that of
 * `lockSuppressionScopeExclusive`, so the two exclude each other.
 */
export async function lockSuppressionScopeExclusiveIn(tx: Transaction, tenant: string, scope: string): Promise<void> {
  await tx.query("SELECT pg_advisory_xact_lock($1::bigint)", [scopeLockKey(tenant, scope)])
}

/** The lock key itself, so that a race test can hold the same lock from another connection. */
export function suppressionScopeLockKey(tenant: string, scope: string): string {
  return scopeLockKey(tenant, scope)
}

/**
 * The fingerprint uses the same key and normalization as account memory (`fingerprint.ts`). The key lives only in a
 * closure of the adapter layer; the database holds only digests.
 */
function statementFingerprint(engine: Engine, statement: string): string {
  return engine.accountMemoryFingerprint(engine.tenant, SUPPRESSION_DOMAIN, "statement", statement)
}

function quoteFingerprints(engine: Engine, fact: Pick<MemoryFactInput, "sources">): readonly string[] {
  return (fact.sources ?? []).flatMap((source) => source.quote === undefined || source.quote.trim() === ""
    ? []
    : [engine.accountMemoryFingerprint(engine.tenant, SUPPRESSION_DOMAIN, "quote", source.quote)])
}

/**
 * Removes suppressed facts. The caller holds the entry row lock, and the shared lock is taken here before reading
 * suppressions, so the write and this read form one decision. When the table is empty no fingerprint is computed, so a
 * deployment without `MIRABASE_ACCOUNT_MEMORY_KEY_SECRET` does not fail here.
 */
export async function withoutSuppressedFacts(
  engine: Engine,
  entry: SuppressionEntry,
  facts: readonly MemoryFactInput[],
): Promise<readonly MemoryFactInput[]> {
  if (facts.length === 0) return facts
  const scopes = suppressionScopes(entry)
  await lockSuppressionScopeShared(engine, scopes.shared)
  const rows = await engine.db.query<{ readonly fingerprint: string }>(
    "SELECT fingerprint FROM fact_suppressions WHERE tenant = $1 AND scope = ANY($2::text[])",
    [engine.tenant, [scopes.shared, scopes.entry]],
  )
  if (rows.rows.length === 0) return facts
  const suppressed = new Set(rows.rows.map((row) => row.fingerprint))
  return facts.filter((fact) =>
    !suppressed.has(statementFingerprint(engine, fact.statement))
    && !quoteFingerprints(engine, fact).some((fingerprint) => suppressed.has(fingerprint)))
}

/**
 * Returns the ids of the suppressed members of this scope. One query fetches the fingerprints of `shared` and of each
 * member's own `entry:<id>` scope, and each member is compared by sentence and quote against its own entry. No lock is
 * taken: the caller holds the exclusive suppression lock of the scope and so reads the committed state. No fingerprint
 * is computed when the table is empty. Used only by dreaming; `withoutSuppressedFacts` remains the path for
 * distillation. With `reason`, only rows of that reason count (approving an undo considers only `forget`: the `correct`
 * row is the one it wrote itself and is about to lift).
 */
export async function suppressedAmong(
  engine: Pick<Engine, "tenant" | "accountMemoryFingerprint">,
  tx: Queryable,
  input: {
    readonly sharedScope: string
    readonly reason?: "forget"
    readonly members: readonly {
      readonly id: string
      readonly entryId: string
      readonly statement: string
      readonly quotes: readonly string[]
    }[]
  },
): Promise<readonly string[]> {
  if (input.members.length === 0) return []
  const scopes = [input.sharedScope, ...input.members.map((member) => `entry:${member.entryId}`)]
  const rows = await tx.query<{ readonly scope: string; readonly fingerprint: string }>(
    "SELECT scope, fingerprint FROM fact_suppressions WHERE tenant = $1 AND scope = ANY($2::text[]) AND ($3::text IS NULL OR reason = $3)",
    [engine.tenant, [...new Set(scopes)], input.reason ?? null],
  )
  if (rows.rows.length === 0) return []
  const byScope = new Map<string, Set<string>>()
  for (const row of rows.rows) {
    const set = byScope.get(row.scope) ?? new Set<string>()
    set.add(row.fingerprint)
    byScope.set(row.scope, set)
  }
  const shared = byScope.get(input.sharedScope) ?? new Set<string>()
  return input.members.filter((member) => {
    const entry = byScope.get(`entry:${member.entryId}`) ?? new Set<string>()
    const statement = engine.accountMemoryFingerprint(engine.tenant, SUPPRESSION_DOMAIN, "statement", member.statement)
    if (shared.has(statement) || entry.has(statement)) return true
    return member.quotes.some((quote) =>
      entry.has(engine.accountMemoryFingerprint(engine.tenant, SUPPRESSION_DOMAIN, "quote", quote)))
  }).map((member) => member.id)
}

/**
 * A repeated suppression keeps the first timestamp. The reason changes in one direction only: a forget after a
 * correction upgrades it to `forget`, and it is never downgraded. If the shared fingerprint row still said `correct`,
 * undoing the correction (`liftCorrectionSuppression`) would also undo the later forget.
 */
export async function suppressFact(
  engine: Engine,
  input: {
    readonly entry: SuppressionEntry
    readonly spaceId: string
    readonly fact: Pick<MemoryFactInput, "statement" | "sources">
    readonly reason: "forget" | "correct"
    readonly createdBy: string
    /**
     * Only the `entry:<id>` scope. An erase by a caller who cannot read every copy of the sentence in the Space
     * (`memory-governance.ts`, `eraseFact`) must not block the copies outside its scope at their next distillation,
     * which the Space fingerprint would.
     */
    readonly entryOnly?: boolean
  },
): Promise<void> {
  const scopes = suppressionScopes(input.entry)
  const statement = statementFingerprint(engine, input.fact.statement)
  const rows = [
    ...(input.entryOnly === true ? [] : [{ scope: scopes.shared, fingerprint: statement }]),
    { scope: scopes.entry, fingerprint: statement },
    ...quoteFingerprints(engine, input.fact).map((fingerprint) => ({ scope: scopes.entry, fingerprint })),
  ]
  await engine.db.query(
    `INSERT INTO fact_suppressions (tenant, scope, fingerprint, space_id, reason, created_by)
     SELECT $1, row.scope, row.fingerprint, $4, $5, $6
       FROM unnest($2::text[], $3::text[]) AS row (scope, fingerprint)
     ON CONFLICT (tenant, scope, fingerprint) DO UPDATE SET reason = 'forget'
       WHERE EXCLUDED.reason = 'forget' AND fact_suppressions.reason = 'correct'`,
    [engine.tenant, rows.map((row) => row.scope), rows.map((row) => row.fingerprint), input.spaceId, input.reason, input.createdBy],
  )
}

/**
 * Removes from `sources` the quotes that `others` also use, compared by fingerprint (a quote fingerprint in the
 * `entry:<id>` scope blocks every fact of that entry). Used when an approval is applied: when two facts were distilled
 * from the same quote and one is closed, recording the quote fingerprint would filter out the remaining one at the next
 * distillation.
 */
export function sourcesWithoutQuotesOf(
  engine: Pick<Engine, "tenant" | "accountMemoryFingerprint">,
  sources: NonNullable<MemoryFactInput["sources"]> | null,
  others: readonly { readonly sources: NonNullable<MemoryFactInput["sources"]> | null }[],
): NonNullable<MemoryFactInput["sources"]> | null {
  if (sources === null) return null
  const fingerprintOf = (quote: string): string => engine.accountMemoryFingerprint(engine.tenant, SUPPRESSION_DOMAIN, "quote", quote)
  const shared = new Set(others.flatMap((fact) => (fact.sources ?? []).flatMap((source) =>
    source.quote === undefined || source.quote.trim() === "" ? [] : [fingerprintOf(source.quote)])))
  return sources.filter((source) => source.quote === undefined || source.quote.trim() === "" || !shared.has(fingerprintOf(source.quote)))
}

type SuppressedFact = Pick<MemoryFactInput, "statement" | "sources">

/**
 * Undoes a correction (`POST /v2/memories/{id}/undo`). Only rows written by `correct` are removed: if the sentence was
 * forgotten later, `suppressFact` has upgraded the reason to `forget`, the row is not deleted here, and the undo does
 * not bring the forgotten sentence back.
 *
 * Fingerprints are shared: two corrections that cite the same quote or state the same sentence have one suppression
 * row. `stillCorrected` lists the facts that other corrections still keep closed; their fingerprints stay, so undoing
 * one correction does not lift a suppression that is still in effect. The `entry` scope compares sentence and quote,
 * the Space scope only the sentence.
 */
export async function liftCorrectionSuppression(
  engine: Engine,
  input: {
    readonly entry: SuppressionEntry
    readonly fact: SuppressedFact
    readonly stillCorrected: { readonly entry: readonly SuppressedFact[]; readonly shared: readonly SuppressedFact[] }
  },
): Promise<void> {
  const scopes = suppressionScopes(input.entry)
  const statement = statementFingerprint(engine, input.fact.statement)
  const keptInEntry = new Set(input.stillCorrected.entry.flatMap((fact) => [statementFingerprint(engine, fact.statement), ...quoteFingerprints(engine, fact)]))
  const keptShared = new Set(input.stillCorrected.shared.map((fact) => statementFingerprint(engine, fact.statement)))
  const lifts = [
    { scope: scopes.entry, fingerprints: [statement, ...quoteFingerprints(engine, input.fact)].filter((value) => !keptInEntry.has(value)) },
    { scope: scopes.shared, fingerprints: keptShared.has(statement) ? [] : [statement] },
  ]
  for (const lift of lifts) {
    if (lift.fingerprints.length === 0) continue
    await engine.db.query(
      `DELETE FROM fact_suppressions
        WHERE tenant = $1 AND scope = $2 AND fingerprint = ANY($3::text[]) AND reason = 'correct'`,
      [engine.tenant, lift.scope, lift.fingerprints],
    )
  }
}

/**
 * Purge of an entry: only the scope that follows the entry is removed. The Space scope holds digests without text and
 * must stay to block the same sentence distilled elsewhere.
 */
export async function eraseEntrySuppressions(tx: Transaction, tenant: string, entryId: string): Promise<void> {
  await tx.query("DELETE FROM fact_suppressions WHERE tenant = $1 AND scope = $2", [tenant, `entry:${entryId}`])
}
