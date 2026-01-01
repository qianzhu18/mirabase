import type { CandidateRow } from "./memory-candidate-store.js"
import { CreateMemoryCandidateRequestSchema } from "../contracts/memory-candidate-contract.js"
import { EngineError } from "../engine-error.js"
import {
  lockWriteResourceRow, lockWriteSpaces, writeTargetNotFound, type WritePolicy,
} from "../authority/write-authority.js"

type SupportingEntry = {
  readonly id: string
  readonly collection_id: string | null
  readonly tier: string
  readonly deleted: boolean
}

type CandidateEvidence = {
  readonly principal_id: string
  readonly supporting_entry_ids: unknown
}

export type CandidateWriteScope = {
  readonly spaceIds: ReadonlySet<string>
  readonly entries: readonly SupportingEntry[]
}

function changedCandidate(): never {
  throw new EngineError("conflict", 409, "Memory candidate changed during this write", "candidate_id")
}

function supportIds(policy: WritePolicy, value: unknown): readonly string[] {
  const parsed = CreateMemoryCandidateRequestSchema.shape.supporting_entry_ids.safeParse(value)
  if (!Array.isArray(value) || !parsed.success || parsed.data === undefined
    || parsed.data.some((id, index) => id !== value[index])) {
    return writeTargetNotFound(policy.operation)
  }
  return parsed.data
}

function liveKnowledge(policy: WritePolicy, entry: SupportingEntry | undefined): SupportingEntry & { collection_id: string } {
  if (entry === undefined || entry.deleted || entry.tier !== "knowledge" || entry.collection_id === null) {
    return writeTargetNotFound(policy.operation)
  }
  return { ...entry, collection_id: entry.collection_id }
}

/** Discover the complete lock set before any Candidate/Entry row lock. */
export async function discoverCandidateScope(
  policy: WritePolicy,
  candidate: CandidateEvidence,
  destinationSpaceId?: string,
): Promise<CandidateWriteScope> {
  const ids = policy.reauthorizeReplay ? [...new Set(supportIds(policy, candidate.supporting_entry_ids))].sort() : []
  if (policy.ownerOnly && ids.length === 0
    && (policy.actor.delegation !== undefined || candidate.principal_id !== policy.actor.principalId)) {
    return writeTargetNotFound(policy.operation)
  }
  const discovered = ids.length === 0 ? [] : (await policy.tx.query<SupportingEntry>(
    `SELECT id, collection_id, tier, deleted FROM entries
      WHERE tenant = $1 AND id = ANY($2::text[]) ORDER BY id`, [policy.actor.tenantId, ids],
  )).rows
  if (discovered.length !== ids.length) return writeTargetNotFound(policy.operation)
  const entries = discovered.map((row) => liveKnowledge(policy, row))
  const supportingSpaces = new Set(entries.map((entry) => entry.collection_id))
  if (policy.operation === "candidate:confirm" && policy.actor.delegation !== undefined && supportingSpaces.size !== 1) {
    return writeTargetNotFound(policy.operation)
  }
  const spaceIds = new Set([...supportingSpaces, ...(destinationSpaceId === undefined ? [] : [destinationSpaceId])])
  if (spaceIds.size > 0) await lockWriteSpaces(policy, [...spaceIds])
  return { spaceIds, entries }
}

export async function lockCandidateSupports(policy: WritePolicy, scope: CandidateWriteScope): Promise<void> {
  for (const discovered of scope.entries) {
    const current = liveKnowledge(policy, await lockWriteResourceRow<SupportingEntry>(policy, discovered.id, "Entry"))
    if (current.collection_id !== discovered.collection_id) changedCandidate()
  }
}

export async function lockCandidateSnapshot(policy: WritePolicy, snapshot: CandidateRow): Promise<CandidateRow> {
  const current = await lockWriteResourceRow<CandidateRow>(policy, snapshot.id, "Candidate")
  if (current === undefined) return writeTargetNotFound(policy.operation)
  if (current.status !== snapshot.status || current.title !== snapshot.title || current.content !== snapshot.content
    || current.source_reference !== snapshot.source_reference || current.principal_id !== snapshot.principal_id
    || JSON.stringify(current.supporting_entry_ids) !== JSON.stringify(snapshot.supporting_entry_ids)
    || current.confirmed_entry_id !== snapshot.confirmed_entry_id
    || current.confirmed_version_id !== snapshot.confirmed_version_id || current.confirmed_job_id !== snapshot.confirmed_job_id) {
    changedCandidate()
  }
  return current
}

/** Existing idempotency winners must stay within the set locked before Candidate/Entry. */
export async function lockCandidateResult(policy: WritePolicy, scope: CandidateWriteScope, entryId: string): Promise<void> {
  const entry = liveKnowledge(policy, await lockWriteResourceRow<SupportingEntry>(policy, entryId, "Entry"))
  if (!scope.spaceIds.has(entry.collection_id)) return writeTargetNotFound(policy.operation)
}

/** Confirmed replay is governed by the actual result, not historical pending evidence. */
export async function lockConfirmedCandidate(policy: WritePolicy, snapshot: CandidateRow): Promise<CandidateRow> {
  if (!policy.reauthorizeReplay) return snapshot
  if (snapshot.confirmed_entry_id === null) return writeTargetNotFound(policy.operation)
  const entry = liveKnowledge(policy, (await policy.tx.query<SupportingEntry>(
    "SELECT id, collection_id, tier, deleted FROM entries WHERE tenant = $1 AND id = $2",
    [policy.actor.tenantId, snapshot.confirmed_entry_id],
  )).rows[0])
  await lockWriteSpaces(policy, [entry.collection_id])
  const current = await lockCandidateSnapshot(policy, snapshot)
  await lockCandidateResult(policy, { spaceIds: new Set([entry.collection_id]), entries: [] }, entry.id)
  return current
}
