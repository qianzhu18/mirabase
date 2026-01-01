import type { Transaction } from "@mirabase/database"
import type { z } from "zod"

import { assertBranchActive, lockBranch, type BranchRow, type BranchScope } from "../../branches/store.js"
import { SPACE_CHANGE_CHANNEL } from "../../change-feed/feed.js"
import type { Engine } from "../../engine.js"
import { EngineError } from "../../engine-error.js"
import { beginEntryWriteAuthority, type EntryWritePolicy } from "../../entries/entry-write-authority.js"
import { openPathWriter, type PathWriter } from "../../paths/store.js"
import { entryWriteActor } from "../../entries/authorized-entry-writes.js"
import type { AuthContext } from "../../access/auth/index.js"
import type { FileLedger } from "../file-write.js"
import { beginOptionalIdempotentCommand, type IdempotencyDecision } from "../../requests/idempotency.js"
import { spaceWriteTransaction } from "../space-write-transaction.js"
import { assertNoMergeInProgress } from "../../tree-jobs/store.js"

/**
 * Entry point of branch writes. Creating a branch and writing in it need only write access to the Space and ignore
 * `write_mode`, so `proposalBoundary` is not used. Key narrowing, ACL and the revocation re-check happen in
 * `beginEntryWriteAuthority` and `openPathWriter`, as for writes to main.
 *
 * Lock order: write authority, Space lock, idempotency check, branch row lock. Idempotency comes before the check that
 * the branch is active, because a merge receipt is replayed after the branch is `merged`.
 */
export type BranchSession = {
  readonly tx: Transaction
  readonly scoped: Engine
  readonly auth: AuthContext
  readonly policy: EntryWritePolicy
  readonly writer: PathWriter
  readonly scope: BranchScope
  readonly branch: BranchRow
  readonly limits: BranchLimits
  /** A transaction that wrote sends one notification before commit. */
  touched: boolean
}

export type BranchLimits = { readonly branchPaths: number }

export type OpenedBranch<T> =
  | { readonly kind: "replay"; readonly body: T }
  | { readonly kind: "open"; readonly session: BranchSession; readonly decision: IdempotencyDecision<T> | undefined }

export async function openBranchWrite<T>(
  tx: Transaction,
  input: {
    readonly scoped: Engine
    readonly auth: AuthContext
    readonly spaceId: string
    readonly branchId: string
    readonly access: "write" | "trash"
    readonly ledger: FileLedger
    readonly responseSchema: z.ZodType<T>
    readonly limits: BranchLimits
    /** Abandon and replay do not require an active branch. */
    readonly allowClosed?: true
    /**
     * Writes that do not change branch nodes (rename and TTL, checkpoints, opaque objects, abandon) are allowed during
     * a merge job. Other writes get 409 `merge_in_progress` while the branch has a queued or running merge job: the
     * resume point of an async merge only moves forward, so a change behind it would not be merged while the last chunk
     * closes the branch as `merged`. Abandon is the way to stop a merge job; its next chunk fails when it sees the
     * closed branch.
     */
    readonly allowDuringMerge?: true
  },
): Promise<OpenedBranch<T>> {
  const { scoped, auth, spaceId, branchId, access, ledger, responseSchema, limits } = input
  const policy = await beginEntryWriteAuthority(tx, scoped, entryWriteActor(auth), access)
  const writer = await openPathWriter(policy, spaceId)
  const decision = await beginOptionalIdempotentCommand(tx, {
    auth, key: ledger.key, operation: ledger.operation, input: ledger.input, responseSchema,
  })
  if (decision?.kind === "replay") return { kind: "replay", body: decision.body }
  const scope = { tenantId: auth.tenant_id, spaceId }
  const branch = await lockBranch(tx, scope, branchId)
  if (input.allowClosed !== true) assertBranchActive(branch)
  // Runs after the branch row lock, which the transaction that creates a merge job also takes. This write therefore
  // either sees the committed job or commits before the job is created.
  if (input.allowDuringMerge !== true) await assertNoMergeInProgress(tx, auth.tenant_id, branch.id)
  return {
    kind: "open", decision,
    session: { tx, scoped, auth, policy, writer, scope, branch, limits, touched: false },
  }
}

/**
 * Branch writes also wake long polls on `changes?branch=`. Hub topics are per Space: a woken waiter re-reads for
 * itself, so sharing one topic between main and branches is correct and only costs an occasional extra read.
 */
export async function notifyBranchChange(session: Pick<BranchSession, "tx" | "scoped" | "scope">): Promise<void> {
  const { tx, scoped, scope } = session
  await tx.query("SELECT pg_notify($1, $2)", [SPACE_CHANGE_CHANNEL, scoped.changeFeed.topic(scope.tenantId, scope.spaceId)])
}

/** Waiters in the same process are woken right after commit, without waiting for the 5-second re-check. */
export async function branchWriteTransaction<T>(
  scoped: Engine,
  scope: BranchScope,
  work: (tx: Transaction) => Promise<T>,
): Promise<T> {
  const result = await spaceWriteTransaction(scoped, work)
  scoped.changeFeed.waiters.publish(scoped.changeFeed.topic(scope.tenantId, scope.spaceId))
  return result
}

export function branchTooLarge(limit: number): EngineError {
  return new EngineError("branch_too_large", 409, `a branch holds at most ${String(limit)} paths`, "branch")
}
