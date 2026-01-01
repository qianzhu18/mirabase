import type { Queryable, Transaction } from "@mirabase/database"
import { versionEditOf, type VersionEdit } from "../entries/version-edit.js"
import { z } from "zod"

import { authWriteIdentity } from "../authority/write-authority.js"
import type { DeveloperApiLimits } from "../developer-api/config.js"
import type { Engine } from "../engine.js"
import { EngineError } from "../engine-error.js"
import { agentMemoryRef } from "../entries/agent-memory-policy.js"
import { createChangeProposal } from "../entries/change-proposals.js"
import { assertEmbedderReadyForEntry } from "../entries/embedding-gate.js"
import type { EntryRow } from "../entries/entry-state.js"
import { enqueuePreparedVersion, writePreparedVersion, type PreparedVersion } from "../entries/entry-version.js"
import { beginEntryWriteAuthority, lockEntryWriteTarget, type EntryWritePolicy } from "../entries/entry-write-authority.js"
import { prepareVersionReplay, replayProvenance } from "../entries/version-replay.js"
import { readEntryPaths } from "../paths/resolve.js"
import { openPathWriter } from "../paths/store.js"
import { assertEntryInWriteRoot } from "../paths/write-root.js"
import { entryWriteActor } from "../entries/authorized-entry-writes.js"
import { recordAccessEvent, recordGovernanceEvent, type GovernanceAction } from "../access/access-events.js"
import type { AuthContext } from "../access/auth/index.js"
import { withSpaceWriteSlot, type DeveloperLimiter } from "./developer-limits.js"
import { beginOptionalIdempotentCommand, completeOptionalIdempotentCommand } from "../requests/idempotency.js"
import { readDeveloperEntry } from "./resources/developer-entry.js"
import { entryVisibility } from "../entries/entry-store.js"
import { spaceOwnerExpression } from "../access/space-access.js"
import { spaceWriteTransaction } from "./space-write-transaction.js"
import { scopeEngine } from "../access/tenant-scope.js"
import { proposalBoundary } from "./tree-operations.js"
import { documentReview } from "./document-review.js"
import type { ConversationReview } from "../entries/entry-create.js"
import { assertIngestCapacity, assertTenantUsageRoom, chargeSpaceUsage } from "./usage-counters.js"
import { diffVersions, type VersionDiff } from "./version-diff.js"

/**
 * Proposals on `/v2`. When an agent in `proposal` mode edits a file of someone else with `Prefer: handling=proposal`,
 * the write is not a 403: it writes a held version plus a `change_proposals` row, and approval by a reviewer copies the
 * held version into a new indexed version.
 *
 * A proposal is visible to its author and to reviewers. A reviewer is anyone who can edit the file directly: the Space
 * owner, or an editor not bound by `proposal` mode (a human or an agent in `direct` mode). Visibility is decided here
 * and `visibleVersionSql` is not relaxed: `GET .../versions/{v}` answers the same for held versions, and reviewers see
 * the diff only through the proposal endpoints.
 */
export const MAX_OPEN_PROPOSALS_PER_AUTHOR = 100

/** The 202 receipt. `applied: false`: the write changed a proposal, not the file. */
export const ProposalReceiptSchema = z.object({
  applied: z.literal(false),
  proposal_id: z.string(),
  entry_id: z.string(),
  base_version_id: z.string(),
  proposed_version_id: z.string(),
}).strict()

export type ProposalReceipt = Readonly<z.infer<typeof ProposalReceiptSchema>>

export const PROPOSAL_PREFERENCE_APPLIED = "handling=proposal"

/**
 * Response headers of a 202 that became a proposal: the applied preference and the location of the proposal.
 */
export function proposalReceiptHeaders(receipt: Pick<ProposalReceipt, "proposal_id">): Record<string, string> {
  return { "preference-applied": PROPOSAL_PREFERENCE_APPLIED, location: `/v2/proposals/${receipt.proposal_id}` }
}

function tooManyOpenProposals(): EngineError {
  return new EngineError("too_many_open_proposals", 409, `an author can have at most ${String(MAX_OPEN_PROPOSALS_PER_AUTHOR)} open proposals in a Space`)
}

/**
 * At most 100 `open` proposals per author in a Space. Held bytes count toward quota, but without a cap one agent could
 * flood the review queue. The caller holds the Space lock and every proposal creation in the Space queues behind it, so
 * the count is exact at commit.
 */
export async function assertProposalRoom(
  tx: Queryable,
  input: { readonly tenantId: string; readonly spaceId: string; readonly author: string; readonly adding: number },
): Promise<void> {
  const row = (await tx.query<{ readonly open: number }>(
    `SELECT count(*)::int AS open
       FROM change_proposals AS p
       JOIN entries AS e ON e.tenant = p.tenant AND e.id = p.entry_id
      WHERE p.tenant = $1 AND e.collection_id = $2 AND p.actor_kind = 'agent' AND p.actor_ref = $3 AND p.status = 'open'`,
    [input.tenantId, input.spaceId, input.author],
  )).rows[0]
  if ((row?.open ?? 0) + input.adding > MAX_OPEN_PROPOSALS_PER_AUTHOR) throw tooManyOpenProposals()
}

/** The proposal author. Always an agent here: `proposalBoundary` constrains only agents. */
export function proposalAuthor(policy: EntryWritePolicy): string {
  const author = policy.actor.agentPrincipalId
  if (author === undefined) throw new EngineError("internal_error", 500, "only an Agent writes proposals")
  return author
}

/**
 * Writes the held version and the proposal row with the same function as `/v1`: it does not advance latest, emit a
 * change event or enqueue. `title` is the file name. The caller holds write authority, the Space lock and the entry row
 * lock, and quota is already charged.
 */
export async function submitProposal(
  tx: Transaction,
  scoped: Engine,
  auth: AuthContext,
  input: {
    readonly policy: EntryWritePolicy
    readonly spaceId: string
    readonly entry: EntryRow
    readonly baseVersionId: string
    readonly title: string
    readonly prepared: PreparedVersion
    /** How the proposed bytes were written over the base (`version-edit.ts`). */
    readonly edit?: VersionEdit
  },
): Promise<ProposalReceipt> {
  const created = await createChangeProposal(tx, scoped, {
    entryId: input.entry.id, baseVersionId: input.baseVersionId, title: input.title, prepared: input.prepared, actor: input.policy.actor,
    ...(input.edit === undefined ? {} : { edit: input.edit }),
    // A proposal is written only where the author's direct write is refused (`proposalBoundary`), and such a writer's
    // documents are candidates (`document-review.ts`); recorded so that acceptance can read it (`acceptedReview`).
    documentReview: "candidate",
  })
  await recordGovernanceEvent(tx, scoped, auth, {
    action: "proposal.create", resourceKind: "proposal", resourceId: created.proposal_id, spaceId: input.spaceId,
  })
  return {
    applied: false, proposal_id: created.proposal_id, entry_id: input.entry.id,
    base_version_id: input.baseVersionId, proposed_version_id: input.prepared.id,
  }
}

export const DEV_PROPOSAL_STATUSES = ["open", "approved", "rejected", "withdrawn"] as const

export type DevProposalStatus = (typeof DEV_PROPOSAL_STATUSES)[number]

export const DevProposalSchema = z.object({
  id: z.string(),
  space_id: z.string(),
  entry_id: z.string(),
  path: z.string().optional(),
  status: z.enum(DEV_PROPOSAL_STATUSES),
  base_version_id: z.string(),
  proposed_version_id: z.string(),
  approved_version_id: z.string().optional(),
  author_principal_id: z.string().optional(),
  reviewed_by_principal_id: z.string().optional(),
  size_bytes: z.number().int(),
  media_type: z.string(),
  sha256: z.string().optional(),
  created_at: z.string(),
  reviewed_at: z.string().optional(),
  closed_at: z.string().optional(),
}).strict()

export type DevProposal = z.infer<typeof DevProposalSchema>

type ProposalRow = {
  readonly id: string
  readonly space_id: string
  readonly entry_id: string
  readonly status: string
  readonly base_version_id: string
  readonly proposed_version_id: string
  readonly accepted_version_id: string | null
  readonly actor_kind: string
  readonly actor_ref: string | null
  readonly handled_by: string | null
  readonly created_at: string
  readonly handled_at: string | null
  readonly sha256: string | null
  readonly mime: string | null
  readonly capture_kind: string | null
  readonly size: string | null
}

/**
 * Stored `accepted` is exposed as `approved`. `superseded` is written only through `/v1` and does not occur here; it is
 * reported as the closed state `rejected`.
 */
function statusOf(status: string): DevProposalStatus {
  if (status === "accepted") return "approved"
  if (status === "open" || status === "rejected" || status === "withdrawn") return status
  return "rejected"
}

/** List parameters use the public names; convert back for the query. */
function storedStatus(status: DevProposalStatus): string {
  return status === "approved" ? "accepted" : status
}

const PROPOSAL_COLUMNS = `
  p.id, e.collection_id AS space_id, p.entry_id, p.status, p.base_version_id, p.proposed_version_id, p.accepted_version_id,
  p.actor_kind, p.actor_ref, p.handled_by, p.created_at::text AS created_at, p.handled_at::text AS handled_at,
  pv.original_sha256 AS sha256, pcap.meta ->> 'mime' AS mime, pcap.kind AS capture_kind, pcap.meta ->> 'size' AS size`

const PROPOSED_VERSION_JOIN = `
  JOIN versions AS pv ON pv.id = p.proposed_version_id
  LEFT JOIN captures AS pcap ON pcap.version_id = pv.id`

/** Converts PostgreSQL timestamptz text to ISO. For display only, never as a cursor. */
function isoOf(text: string): string {
  return new Date(text).toISOString()
}

function proposalView(row: ProposalRow, path: string | undefined): DevProposal {
  const status = statusOf(row.status)
  const reviewed = status === "approved" || status === "rejected"
  const size = Number(row.size ?? 0)
  return {
    id: row.id, space_id: row.space_id, entry_id: row.entry_id,
    ...(path === undefined ? {} : { path }),
    status, base_version_id: row.base_version_id, proposed_version_id: row.proposed_version_id,
    ...(row.accepted_version_id === null ? {} : { approved_version_id: row.accepted_version_id }),
    ...(row.actor_kind === "agent" && row.actor_ref !== null ? { author_principal_id: row.actor_ref } : {}),
    ...(reviewed && row.handled_by !== null ? { reviewed_by_principal_id: row.handled_by } : {}),
    size_bytes: Number.isSafeInteger(size) && size >= 0 ? size : 0,
    media_type: row.mime !== null && row.mime.trim() !== "" ? row.mime
      : row.capture_kind === "content" ? "text/plain" : "application/octet-stream",
    ...(row.sha256 === null ? {} : { sha256: row.sha256 }),
    created_at: isoOf(row.created_at),
    ...(reviewed && row.handled_at !== null ? { reviewed_at: isoOf(row.handled_at) } : {}),
    ...(status !== "open" && row.handled_at !== null ? { closed_at: isoOf(row.handled_at) } : {}),
  }
}

/**
 * Paths are as of the read: a file in the trash has no node and reports no path. Paths are user text and are fetched
 * only for rows already checked for visibility.
 */
async function withPaths(db: Queryable, tenantId: string, rows: readonly ProposalRow[]): Promise<readonly DevProposal[]> {
  const paths = await readEntryPaths(db, tenantId, [...new Set(rows.map((row) => row.entry_id))])
  return rows.map((row) => proposalView(row, paths.get(row.entry_id)?.path))
}

/**
 * Who can see a proposal: the entry must be visible (Space ACL, key narrowing) and the caller must be the author or a
 * reviewer. Viewers and other agents in `proposal` mode get the same 404 as a missing proposal. A proposal stays
 * visible after its entry is trashed (approval is then 409) and is deleted when the entry is purged.
 */
function proposalAccess(params: unknown[], auth: AuthContext): { readonly from: string; readonly where: readonly string[] } {
  const visible = entryVisibility(params, auth)
  const principal = `$${String(params.push(auth.principal_id))}`
  const agent = authWriteIdentity(auth).agentPrincipalId !== undefined
  const authorRef = agentMemoryRef(auth)
  const author = authorRef === undefined ? "FALSE" : `(p.actor_kind = 'agent' AND p.actor_ref = $${String(params.push(authorRef))})`
  // A reviewer must also be able to edit the file directly: for an editor with a write root (or a read root when none
  // is set) the node of the file must be under the root, the same check as `assertEntryInWriteRoot` in
  // `assertReviewer`. Otherwise lists and diffs would show unapproved content to someone who cannot approve it. When
  // the two roots are disjoint the entry is already excluded by the read root (`entryVisibility`), so no intersection
  // is needed here. App members have NULL in both columns, so this clause is always true for them.
  const reviewer = `(${spaceOwnerExpression("l")} = ${principal} OR EXISTS (
      SELECT 1 FROM space_acl AS reviewer
       WHERE reviewer.tenant = l.tenant AND reviewer.space_id = l.id AND reviewer.principal_id = ${principal}
         AND reviewer.role = 'editor'${agent ? " AND reviewer.write_mode = 'direct'" : ""}
         AND (COALESCE(reviewer.write_root_node_id, reviewer.read_root_node_id) IS NULL OR EXISTS (
           SELECT 1 FROM path_nodes AS reviewed
            WHERE reviewed.tenant = e.tenant AND reviewed.space_id = l.id AND reviewed.entry_id = e.id
              AND reviewed.ancestor_ids @> ARRAY[COALESCE(reviewer.write_root_node_id, reviewer.read_root_node_id)]::text[]))))`
  return {
    from: `${visible.from} JOIN change_proposals AS p ON p.tenant = e.tenant AND p.entry_id = e.id ${PROPOSED_VERSION_JOIN}`,
    where: [...visible.where, `(${author} OR ${reviewer})`],
  }
}

export async function readVisibleProposal(db: Queryable, auth: AuthContext, proposalId: string): Promise<DevProposal | undefined> {
  const params: unknown[] = []
  const access = proposalAccess(params, auth)
  const rows = await db.query<ProposalRow>(
    `SELECT ${PROPOSAL_COLUMNS} ${access.from} WHERE ${[...access.where, `p.id = $${String(params.push(proposalId))}`].join(" AND ")}`,
    params,
  )
  return (await withPaths(db, auth.tenant_id, rows.rows))[0]
}

export type ProposalListQuery = {
  readonly spaceId: string
  readonly status: DevProposalStatus
  readonly entryId?: string
  readonly authorId?: string
  readonly limit: number
  readonly cursor?: string
}

const ProposalCursorSchema = z.tuple([z.string().regex(/^\d{4}-\d{2}-\d{2} /u), z.string().min(1).max(256)])

/**
 * The cursor is `[created_at text, id]` of the last row of the previous page, base64url. The time is PostgreSQL text
 * (microseconds) and never passes through a JS Date.
 */
function decodeProposalCursor(cursor: string): z.infer<typeof ProposalCursorSchema> {
  let raw: unknown
  try {
    raw = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"))
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    raw = undefined
  }
  const decoded = ProposalCursorSchema.safeParse(raw)
  if (!decoded.success) throw new EngineError("validation_error", 422, "Invalid proposal cursor", "cursor")
  return decoded.data
}

/**
 * Oldest first: ordered by `(created_at, id)`, where id only breaks ties. Proposal ids are random, so ordering by id
 * alone would be arbitrary.
 */
export async function listVisibleProposals(
  db: Queryable,
  auth: AuthContext,
  query: ProposalListQuery,
): Promise<{ readonly data: readonly DevProposal[]; readonly next_cursor?: string }> {
  const params: unknown[] = []
  const access = proposalAccess(params, auth)
  const where = [
    ...access.where,
    `e.collection_id = $${String(params.push(query.spaceId))}`,
    `p.status = $${String(params.push(storedStatus(query.status)))}`,
  ]
  if (query.entryId !== undefined) where.push(`p.entry_id = $${String(params.push(query.entryId))}`)
  if (query.authorId !== undefined) where.push(`p.actor_kind = 'agent' AND p.actor_ref = $${String(params.push(query.authorId))}`)
  if (query.cursor !== undefined) {
    const [createdAt, id] = decodeProposalCursor(query.cursor)
    where.push(`(p.created_at, p.id) > ($${String(params.push(createdAt))}::timestamptz, $${String(params.push(id))})`)
  }
  const rows = (await db.query<ProposalRow>(
    `SELECT ${PROPOSAL_COLUMNS} ${access.from} WHERE ${where.join(" AND ")}
      ORDER BY p.created_at, p.id LIMIT $${String(params.push(query.limit + 1))}`,
    params,
  )).rows
  const page = rows.slice(0, query.limit)
  const data = await withPaths(db, auth.tenant_id, page)
  const last = page.at(-1)
  return {
    data,
    ...(rows.length > query.limit && last !== undefined
      ? { next_cursor: Buffer.from(JSON.stringify([last.created_at, last.id])).toString("base64url") }
      : {}),
  }
}

export type ProposalDecision = "approve" | "reject" | "withdraw"

const GOVERNANCE: Readonly<Record<ProposalDecision, GovernanceAction>> = {
  approve: "proposal.approve",
  reject: "proposal.reject",
  withdraw: "proposal.withdraw",
}

function proposalNotFound(): EngineError {
  return new EngineError("not_found", 404, "Proposal not found", "proposal_id")
}

function proposalClosed(): EngineError {
  return new EngineError("proposal_closed", 409, "this proposal is no longer open")
}

function proposalConflict(currentVersionId: string | undefined): EngineError {
  return new EngineError(
    "proposal_conflict", 409, "the file changed after this proposal was made; submit a new one", undefined, false, undefined, currentVersionId,
  )
}

type LockedProposal = {
  readonly id: string
  readonly entry_id: string
  readonly status: string
  readonly base_version_id: string
  readonly proposed_version_id: string
  readonly actor_kind: "user" | "pi" | "agent" | "import" | "system"
  readonly actor_ref: string | null
}

export type ProposalCommand = {
  readonly proposalId: string
  readonly decision: ProposalDecision
  readonly message: string | undefined
  readonly idempotencyKey: string | undefined
}

/**
 * A reviewer is someone who can edit the file directly. Write authority already checked the editor role; this checks
 * the `proposal` constraint and the write root.
 */
async function assertReviewer(
  policy: EntryWritePolicy,
  writer: Awaited<ReturnType<typeof openPathWriter>>,
  entry: EntryRow,
): Promise<void> {
  if (await proposalBoundary(writer, policy) !== undefined) {
    throw new EngineError("forbidden", 403, "only a member who can change this file directly can review its proposals")
  }
  await assertEntryInWriteRoot(writer, entry, "proposal_id")
}

function assertAuthor(policy: EntryWritePolicy, proposal: LockedProposal): void {
  const author = policy.actor.agentPrincipalId
  if (author === undefined || proposal.actor_kind !== "agent" || proposal.actor_ref !== author) {
    throw new EngineError("forbidden", 403, "only the author can withdraw a proposal")
  }
}

/**
 * Writes as `/v1` accept does: `prepareVersionReplay` copies the held version into a new indexed version with
 * `updated_from` set to latest, the agent as author and `provenance.accepted_proposal_id`, enqueues it and emits an
 * `update` event. The bytes are shared with the original, so only one `writes` unit is charged. The fresh buffer is not
 * written: the bytes would have to be read from the original store, which is not done inside a transaction.
 */
async function approveLocked(
  tx: Transaction,
  scoped: Engine,
  input: {
    readonly limits: DeveloperApiLimits
    readonly auth: AuthContext
    readonly spaceId: string
    readonly entry: EntryRow
    readonly proposal: LockedProposal
    readonly message: string | undefined
    /** The reviewer's own decision for a direct write (`document-review.ts`). */
    readonly reviewerReview: ConversationReview
  },
): Promise<string> {
  const { limits, auth, spaceId, entry, proposal, message } = input
  const latest = entry.latest_version_id ?? undefined
  if (entry.deleted || entry.deletion_mode === "purge" || latest !== proposal.base_version_id) throw proposalConflict(latest)
  await chargeSpaceUsage(tx, limits, { tenantId: auth.tenant_id, spaceId, metric: "writes", amount: 1 })
  const replay = await prepareVersionReplay(tx, entry.id, proposal.proposed_version_id)
  const { actor: _actor, checkbox_only: _checkbox, proposal: _proposal, ...provenance } = replayProvenance(replay.provenance)
  // The proposal was computed against the base, which acceptance requires to still be the latest version: the record of
  // how the proposed bytes were written holds for the accepted version too.
  const edit = versionEditOf(replay.provenance["edit"])
  await writePreparedVersion(tx, scoped, {
    entryId: entry.id, version: replay.prepared, sourceReplayVersionId: proposal.proposed_version_id,
    provenance: {
      ...provenance, ...(edit === undefined ? {} : { edit }),
      updated_from: latest, operation: "replace", accepted_proposal_id: proposal.id, written_at: new Date().toISOString(),
      documentReview: acceptedReview(replay.provenance, input.reviewerReview),
    },
    authorship: { kind: proposal.actor_kind, ref: proposal.actor_ref },
  })
  // `message_by` is the closed set `user`/`pi`; the message is written by the reviewer, not the agent.
  if (message !== undefined) await tx.query("UPDATE versions SET message = $1, message_by = 'user' WHERE id = $2", [message, replay.prepared.id])
  await enqueuePreparedVersion(tx, { tenant: auth.tenant_id, entryId: entry.id, prepared: replay.prepared })
  return replay.prepared.id
}

/**
 * The review decision of an accepted proposal: confirmed only when both the proposer (what
 * `submitProposal` recorded on the held version) and the accepting reviewer would have recorded `confirmed` for a
 * direct write. The proposer wrote the text and the reviewer approved a file change, not a memory; a proposal comes from
 * an agent in `proposal` mode, whose own writes are candidates, so in practice an accepted proposal distills candidate
 * memories for the reviewer to confirm. A held version without the key (written before it was recorded) is a
 * candidate.
 */
function acceptedReview(held: Readonly<Record<string, unknown>>, reviewer: ConversationReview): ConversationReview {
  return held["documentReview"] === "confirmed" && reviewer === "confirmed" ? "confirmed" : "candidate"
}

/**
 * Writes only this row: reject and withdraw do not touch the entry or emit a change event. Approve additionally writes
 * the new version.
 */
async function closeProposal(
  tx: Transaction,
  input: { readonly id: string; readonly status: string; readonly handledBy: string; readonly acceptedVersionId?: string },
): Promise<void> {
  await tx.query(
    `UPDATE change_proposals SET status = $2, handled_by = $3, handled_at = now(), accepted_version_id = COALESCE($4, accepted_version_id)
      WHERE id = $1`,
    [input.id, input.status, input.handledBy, input.acceptedVersionId ?? null],
  )
}

/**
 * Finds the Space of a proposal without locks. Visibility is checked first: an invisible proposal is the same 404 as a
 * missing one and takes no write slot of that Space.
 */
async function discoverProposal(db: Queryable, auth: AuthContext, proposalId: string): Promise<DevProposal> {
  const visible = await readVisibleProposal(db, auth, proposalId)
  if (visible === undefined) throw proposalNotFound()
  return visible
}

/**
 * Approve, reject or withdraw a proposal. Lock order is Space, entry, proposal row, the same as `/v1` accept: read the
 * proposal without a lock to find the entry, write authority, Space, idempotency, entry row lock, proposal row `FOR
 * UPDATE`, check identity, status and base, then write. A replay with the same idempotency key takes precedence over
 * `proposal_closed`.
 */
export async function decideProposal(
  engine: Engine,
  auth: AuthContext,
  context: { readonly limiter: DeveloperLimiter; readonly limits: DeveloperApiLimits },
  command: ProposalCommand,
): Promise<DevProposal> {
  const { proposalId, decision } = command
  const scoped = scopeEngine(engine, auth)
  const discovered = await discoverProposal(scoped.db, auth, proposalId)
  if (decision === "approve") {
    await assertTenantUsageRoom(scoped.db, context.limits, { tenantId: auth.tenant_id, metric: "writes", amount: 1 })
    await assertIngestCapacity(scoped.db, context.limits, auth.tenant_id)
    await assertEmbedderReadyForEntry(scoped, discovered.entry_id)
  }
  const spaceId = discovered.space_id
  return withSpaceWriteSlot(context.limiter, auth, spaceId, () => spaceWriteTransaction(scoped, async (tx) => {
    const policy = await beginEntryWriteAuthority(tx, scoped, entryWriteActor(auth), "write")
    const writer = await openPathWriter(policy, spaceId)
    const idempotency = await beginOptionalIdempotentCommand(tx, {
      auth, key: command.idempotencyKey, operation: `v2:proposals:${decision}`,
      input: { proposal_id: proposalId, ...(command.message === undefined ? {} : { message: command.message }) },
      responseSchema: DevProposalSchema,
    })
    if (idempotency?.kind === "replay") return idempotency.body
    const entry = await lockEntryWriteTarget(policy, { spaceId, entryId: discovered.entry_id, includeDeleted: true })
    if (entry === undefined) throw proposalNotFound()
    const proposal = (await tx.query<LockedProposal>(
      `SELECT id, entry_id, status, base_version_id, proposed_version_id, actor_kind, actor_ref
         FROM change_proposals WHERE tenant = $1 AND id = $2 FOR UPDATE`,
      [auth.tenant_id, proposalId],
    )).rows[0]
    if (proposal?.entry_id !== entry.id) throw proposalNotFound()
    if (decision === "withdraw") assertAuthor(policy, proposal)
    else await assertReviewer(policy, writer, entry)
    if (proposal.status !== "open") throw proposalClosed()
    const handledBy = auth.principal_id
    if (decision === "approve") {
      const versionId = await approveLocked(tx, scoped, {
        limits: context.limits, auth, spaceId, entry, proposal, message: command.message,
        reviewerReview: await documentReview(auth, writer, policy),
      })
      await closeProposal(tx, { id: proposal.id, status: "accepted", handledBy, acceptedVersionId: versionId })
    } else {
      await closeProposal(tx, { id: proposal.id, status: decision === "reject" ? "rejected" : "withdrawn", handledBy })
    }
    await recordGovernanceEvent(tx, scoped, auth, {
      action: GOVERNANCE[decision], resourceKind: "proposal", resourceId: proposal.id, spaceId,
    })
    // Visibility was checked before the action and the row is readable in this transaction; if not, the state is
    // unexpected and no receipt is fabricated.
    const body = await readVisibleProposal(tx, auth, proposal.id)
    if (body === undefined) throw new EngineError("internal_error", 500, "the handled proposal is not readable")
    await completeOptionalIdempotentCommand({ tx, decision: idempotency, status: 200, body })
    return body
  }))
}

// ---- diff ---------------------------------------------------------------------------------------------

/**
 * Diff of a proposal, shaped like `GET /v2/entries/{id}/diff`. `base` compares with the base of the proposal and
 * `latest` with the current latest version of the file, so a reviewer sees what still differs after the base moved.
 * Held versions are exposed to editors only here, after the author-or-reviewer check (`includeHeld`).
 */
export async function proposalDiff(
  engine: Engine,
  auth: AuthContext,
  input: { readonly proposalId: string; readonly against: "base" | "latest" },
): Promise<VersionDiff> {
  const proposal = await readVisibleProposal(engine.db, auth, input.proposalId)
  if (proposal === undefined) throw proposalNotFound()
  // A trashed file has no diff: the read path treats it as missing.
  const entry = await readDeveloperEntry(engine.db, auth, proposal.entry_id)
  if (entry === undefined) throw new EngineError("not_found", 404, "the file of this proposal is not readable", "proposal_id")
  const from = input.against === "base" ? proposal.base_version_id : entry.latest_version_id
  const diff = await diffVersions(engine, auth, entry, { from, to: proposal.proposed_version_id, held: { includeHeld: true } })
  await recordAccessEvent(engine.db, auth, {
    action: "proposal.read", resourceKind: "proposal", resourceId: proposal.id, versionId: proposal.proposed_version_id, spaceId: proposal.space_id,
  })
  return diff
}
