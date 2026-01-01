import type { Transaction } from "@mirabase/database"

import type { Engine } from "../engine.js"
import { EngineError } from "../engine-error.js"
import type { EntryRow } from "./entry-state.js"
import {
  beginWriteAuthority, lockWriteResourceRow, lockWriteSpaces, sealWriteActor,
  type WriteActor, type WritePolicy,
} from "../authority/write-authority.js"

export type EntryWriteActor = WriteActor
export const sealEntryWriteActor = sealWriteActor
export type EntryWriteAccess = "write" | "manage" | "trash"
export type EntryWritePolicy = WritePolicy & { readonly access: EntryWriteAccess }

const ENTRY_WRITE_OPERATIONS = { write: "entry:update", manage: "entry:delete", trash: "file:trash" } as const

function notFound(): never {
  throw new EngineError("not_found", 404, "Entry or Space not found")
}

/**
 * `trash` needs less than `entry:delete`: editor is enough. An agent's private memories and profiles are invisible to
 * non-owners, so an editor must not turn an unseen entry into a tombstone by id. The rule matches
 * `agentMemoryVisibilitySql` on the read path, and invisible returns the same 404 as missing. Delegations and agent
 * identities are checked below instead.
 */
async function assertTrashVisible(policy: EntryWritePolicy, entry: EntryRow): Promise<void> {
  const publicScope = entry.memory_scope == null || entry.memory_scope === "project"
  if (publicScope && entry.source_type !== "agent_profile") return
  const owned = await policy.tx.query(
    "SELECT 1 FROM collections WHERE tenant = $1 AND id = $2 AND owner_principal_id = $3",
    [policy.actor.tenantId, entry.collection_id, policy.actor.principalId],
  )
  if (owned.rows.length === 0) return notFound()
}

/** Entry's established internal signatures retain their write/manage semantics. */
export async function beginEntryWriteAuthority(
  tx: Transaction, engine: Engine, actor: EntryWriteActor, access: EntryWriteAccess,
): Promise<EntryWritePolicy> {
  return { ...(await beginWriteAuthority(tx, engine, actor, ENTRY_WRITE_OPERATIONS[access])), access }
}

/** Space first, then Entry: existing transition triggers take the same Space write lock. */
export async function lockEntryWriteTarget(
  policy: EntryWritePolicy,
  target: {
    readonly spaceId?: string
    readonly entryId?: string
    readonly includeDeleted?: boolean
    readonly allowProfileProposal?: boolean
  },
): Promise<EntryRow | undefined> {
  const { tx, actor } = policy
  const discovered = target.entryId === undefined ? undefined : (await tx.query<EntryRow>(
    "SELECT * FROM entries WHERE tenant = $1 AND id = $2",
    [actor.tenantId, target.entryId],
  )).rows[0]
  if (target.entryId !== undefined && discovered === undefined) return notFound()
  if (target.spaceId !== undefined && discovered !== undefined && discovered.collection_id !== target.spaceId) {
    // An entry outside the narrowed scope gets the same answer as a missing one: a 409 here would reveal that the id
    // exists in another Space.
    const bound = actor.delegation?.spaceIds ?? policy.keySpaceIds
    if (bound !== undefined
      && (discovered.collection_id === null || !bound.includes(discovered.collection_id))) return notFound()
    throw new EngineError("conflict", 409, "Entry belongs to a different Space", "space_id")
  }
  const spaceIds = [...new Set([target.spaceId, discovered?.collection_id]
    .filter((id): id is string => typeof id === "string"))].sort()
  if (spaceIds.length === 0) return notFound()
  await lockWriteSpaces(policy, spaceIds)
  if (target.entryId === undefined) return undefined
  const grantId = actor.delegation?.grantId ?? actor.entryDelegation?.grantId ?? actor.agentPrincipalId
  if (grantId !== undefined && discovered?.memory_scope != null && discovered.memory_scope !== "project"
    && discovered.memory_scope !== `agent:${grantId}`) return notFound()
  const current = await lockWriteResourceRow<EntryRow>(policy, target.entryId)
  if (current === undefined || current.tier !== "knowledge"
    || (!target.includeDeleted && current.deleted)) return notFound()
  if (grantId !== undefined && current.memory_scope != null && current.memory_scope !== "project"
    && current.memory_scope !== `agent:${grantId}`) return notFound()
  if (grantId === undefined && policy.access === "trash") await assertTrashVisible(policy, current)
  if (grantId !== undefined && current.source_type === "agent_profile" && target.allowProfileProposal !== true) {
    throw new EngineError("forbidden", 403, "Only the owner can write an Agent profile")
  }
  // Discovery is not authority. Never acquire an unplanned Space lock after the Entry lock.
  if (current.collection_id !== discovered?.collection_id) {
    throw new EngineError("conflict", 409, "Entry changed Space during this write", "space_id")
  }
  if (target.spaceId !== undefined && current.collection_id !== target.spaceId) {
    throw new EngineError("conflict", 409, "Entry belongs to a different Space", "space_id")
  }
  return current
}
