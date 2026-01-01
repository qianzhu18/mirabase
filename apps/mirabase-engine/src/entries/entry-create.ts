import { authorizeGeneratedSources, sameGeneratedSources, type GeneratedSource } from "./generated-sources.js"
import type { VersionEdit } from "./version-edit.js"
import { beginIdempotentCommand, completeIdempotentCommand } from "../requests/idempotency.js"
import { engineInTransaction } from "../access/tenant-scope.js"
import { updateEntryWithAuthority } from "./entries.js"
import { DurableEntryReceiptSchema } from "./write-receipt.js"
import { findWriteDuplicate, assertDuplicateResolution, type DuplicateResolution, type DeduplicatedInto } from "./write-deduplication.js"
import { storeEmbeddingHandoff, type EmbeddedTexts } from "./embedding-handoff.js"
import { attachAgentMemory, type AgentMemoryMetadata } from "./agent-memory-policy.js"
import { createHash } from "node:crypto"
import type { Transaction } from "@mirabase/database"

import { acquireAdvisoryXactLock } from "../db/advisory-lock.js"
import type { CreateEntryRequest, EntryReceipt } from "../contract.js"
import type { Engine } from "../engine.js"
import { EngineError } from "../engine-error.js"
import { assertEmbedderReadyForWrite } from "./embedding-gate.js"
import { receiptFor, type EntryRow, type VersionRow } from "./entry-state.js"
import { beginEntryWriteAuthority, lockEntryWriteTarget, type EntryWriteActor, type EntryWritePolicy } from "./entry-write-authority.js"
import {
  discardPreparedVersion,
  enqueuePreparedVersion,
  prepareVersion,
  writePreparedVersion,
  type CaptureInput,
  type PreparedVersion,
} from "./entry-version.js"
import { newId } from "../ids.js"
import { versionAuthorship } from "./version-metadata.js"
import { requiredSpaceId } from "../db/space-truth.js"
import { assertNever, type ProcessingTier } from "../processing-contracts.js"
import {
  assertRequestedTier,
  memoryIsConfirmed,
  readAuthorizedWrite,
  type ServerWriteAuthorization,
} from "../authority/tier-policy.js"

/**
 * Returns the part of the input that defines write identity. A reading copy is not part of it: only that top-level URL
 * field is omitted, keeping key order and the raw input to persist.
 */
export function captureInputIdentity(input: CaptureInput): CaptureInput {
  // Bytes are identified by their digest; serializing the body into the hash would be far larger.
  if (input.kind === "bytes") return { ...input, body: new Uint8Array(0) }
  if (input.kind !== "url") return input
  const { snapshot_html: _snapshotHtml, ...identity } = input
  return identity
}

export function inputHash(input: CaptureInput): string {
  return createHash("sha256").update(JSON.stringify(captureInputIdentity(input))).digest("hex")
}

export type DurableWriteRequest = Omit<CreateEntryRequest, "input"> & {
  readonly input: CaptureInput
}

/**
 * External ledger write-back in the same transaction as the version write.
 *
 * The `upload_ledger` row of a direct upload must settle together with the entry, version and job. Otherwise the ledger
 * says complete without an entry, or the entry exists while the ledger is pending and a replay creates a second one.
 *
 * Contract: throw when the claim fails, which rolls back the whole transaction. It is called after the version and
 * parse job are written, so the row behind `versionId` and its parse job already exist. Delegated writes reuse the hook
 * to attach tags atomically. It runs only when a new version is created, not on a receipt replay.
 */
export type DurableWriteLedger = (
  tx: Transaction,
  written: { readonly entryId: string; readonly versionId: string; readonly versionCreated: boolean; readonly deduplicatedInto?: DeduplicatedInto },
) => Promise<void>

/**
 * Version-level write metadata, stored in `captures.provenance`.
 *
 * Title and operation are facts of the moment of writing. `documents` is rebuilt by the parse stage and `entries` is
 * per entry, so neither can hold them; provenance already holds version-level write facts and shares the version row's
 * transaction.
 *
 * When the argument is omitted the provenance JSON is unchanged.
 */
export type ConversationReview = "candidate" | "confirmed"
export type ConversationDirectives = "apply" | "report"
/**
 * Who wrote a conversation batch: the principal, the key when there was one, and the transport. A directive distilled
 * from the batch reaches only what this writer could read (`memory/directive-reach.ts`).
 */
export type ConversationWriter = { readonly principal_id?: string; readonly key_id?: string; readonly via: "mcp" | "rest" }

/**
 * Where this version came from: a `/v2` copy records the source entry's version, a branch merge records the branch. The
 * key is written only when the caller supplies it. A version that replays another one (rollback, rename, accepted
 * proposal) must strip it; see `replayProvenance`.
 */
export type VersionLineage =
  | { readonly kind: "copy"; readonly entry_id: string; readonly version_id: string }
  | { readonly kind: "branch_merge"; readonly branch_id: string }

export type VersionWriteMetadata = AgentMemoryMetadata & {
  readonly sources?: readonly GeneratedSource[]
  /** How the bytes were written (`version-edit.ts`); stored as `provenance.edit`. */
  readonly edit?: VersionEdit
  readonly duplicateResolution?: DuplicateResolution
  readonly title?: string
  readonly operation?: "create" | "append" | "replace" | "correct"
  readonly reason?: string
  readonly actor?: { readonly kind: "delegated"; readonly purpose: "rss"; readonly grant_id: string }
  readonly authorRef?: string
  /** `/v2` conversation batches: whether the writer holds `memory:confirm`. See `ingest/stage-distill.ts`. */
  readonly conversationReview?: ConversationReview
  /**
   * `/v2` conversation batches: the role of each message of the stored transcript, in order. Read when a distilled
   * user directive is checked against who said it (`memory/directive-guard.ts`). Other callers never write this key.
   */
  readonly conversationRoles?: readonly string[]
  /**
   * `/v2` conversation batches: set when the batch is a note the calling agent wrote itself rather than turns of a
   * conversation (`AGENT_NOTE_SESSION_PREFIX`). It can never be the source of a user directive.
   */
  readonly conversationAuthor?: "agent"
  /**
   * `/v2` conversation batches: what a user directive ("forget X") distilled from this batch may do, decided from the
   * writer when the batch was written (`cloud-api/entry-ingest.ts`, `conversationDirectives`). `report`: it is stored
   * as a candidate (listed under `GET /v2/memories?status=candidate`) and retires and masks nothing.
   * Absent (batches written before it was recorded): the batch's `conversationReview` decides, as before.
   */
  readonly conversationDirectives?: ConversationDirectives
  /** `/v2` conversation batches: the key that wrote the batch and whether it came through an MCP tool call. Recorded only. */
  readonly conversationWriter?: ConversationWriter
  readonly lineage?: VersionLineage
  /**
   * Developer API documents (files, texts, web pages): whether memories distilled from this version take effect or wait
   * for review, decided from the writer at write time (`cloud-api/document-review.ts`). Other callers never write it.
   */
  readonly documentReview?: ConversationReview
  /** `/v2` file writes: the caller's session this change came from. Recorded only and returned by lineage reads. */
  readonly sessionId?: string
  /** `/v2` conversation batches: the caller's distillation guidance (`memory_instructions`), appended to the prompt. */
  readonly memoryInstructions?: string
  /** `/v2` conversation batches: the language memories are written in (`memory_output_language`), a canonical tag. Other callers never write this key. */
  readonly memoryOutputLanguage?: string
  /**
   * `/v2` memory corrections: the kind of the memory this one replaces when `memory_kind` (a closed set of three) cannot
   * hold it (`profile`, `experience`…), so the correction keeps the kind (`cloud-api/memory-correction.ts`).
   */
  readonly memoryFactKind?: string
  /**
   * Memories: the writer's "applies when" cues (`memory-model/applicability-cues.ts`), already normalized. The index
   * stage embeds them (`memory/applicability-cue-embeddings.ts`). Other callers never write this key.
   */
  readonly appliesWhen?: readonly string[]
}

export function versionMetadataProvenance(
  metadata: VersionWriteMetadata | undefined,
): Pick<VersionWriteMetadata, "title" | "operation" | "reason" | "actor" | "duplicateResolution" | "conversationReview" | "conversationRoles" | "conversationAuthor" | "conversationDirectives" | "conversationWriter" | "memoryInstructions" | "memoryOutputLanguage" | "memoryFactKind" | "appliesWhen" | "lineage" | "sessionId" | "documentReview" | "edit"> {
  if (metadata === undefined) return {}
  return {
    ...(metadata.edit === undefined ? {} : { edit: metadata.edit }),
    ...(metadata.lineage === undefined ? {} : { lineage: metadata.lineage }),
    ...(metadata.sessionId === undefined ? {} : { sessionId: metadata.sessionId }),
    ...(metadata.conversationReview === undefined ? {} : { conversationReview: metadata.conversationReview }),
    ...(metadata.documentReview === undefined ? {} : { documentReview: metadata.documentReview }),
    ...(metadata.conversationRoles === undefined ? {} : { conversationRoles: metadata.conversationRoles }),
    ...(metadata.conversationAuthor === undefined ? {} : { conversationAuthor: metadata.conversationAuthor }),
    ...(metadata.conversationDirectives === undefined ? {} : { conversationDirectives: metadata.conversationDirectives }),
    ...(metadata.conversationWriter === undefined ? {} : { conversationWriter: metadata.conversationWriter }),
    ...(metadata.memoryInstructions === undefined ? {} : { memoryInstructions: metadata.memoryInstructions }),
    ...(metadata.memoryOutputLanguage === undefined ? {} : { memoryOutputLanguage: metadata.memoryOutputLanguage }),
    ...(metadata.memoryFactKind === undefined ? {} : { memoryFactKind: metadata.memoryFactKind }),
    ...(metadata.appliesWhen === undefined || metadata.appliesWhen.length === 0 ? {} : { appliesWhen: metadata.appliesWhen }),
    ...(metadata.duplicateResolution === undefined ? {} : { duplicateResolution: metadata.duplicateResolution }),
    ...(metadata.title === undefined ? {} : { title: metadata.title }),
    ...(metadata.operation === undefined ? {} : { operation: metadata.operation }),
    ...(metadata.reason === undefined ? {} : { reason: metadata.reason }),
    ...(metadata.actor === undefined ? {} : { actor: metadata.actor }),
  }
}

export type EntryTransactionRelation = {
  readonly authorize: (tx: Transaction, inputHash: string) => Promise<void>
  readonly link: (
    tx: Transaction,
    target: {
      readonly entryId: string
      readonly versionId?: string
      readonly proposalId?: string
      readonly tier: ProcessingTier
      readonly memoryConfirmed: boolean
    },
  ) => Promise<void>
}

type EntryWriteOperation = {
  readonly request: DurableWriteRequest
  readonly authorization: ServerWriteAuthorization
  readonly relation?: EntryTransactionRelation
  readonly metadata?: VersionWriteMetadata
  readonly ledger?: DurableWriteLedger
  /**
   * Read-only check of the external ledger. It must not take the ledger row lock early: the claim still happens after
   * the version and job are written.
   */
  readonly assertLedgerPending?: (tx: Transaction) => Promise<void>
  readonly authority?: { readonly actor: EntryWriteActor; readonly spaceId: string }
  /** Relation-authorized writes (e.g. memory.confirm) retain attribution without granting entry:write. */
  readonly actor?: EntryWriteActor
  /**
   * Prepared outside the outer transaction. The outer committer cleans up the original on failure or when it is unused.
   */
  readonly preparedVersion?: PreparedVersion
  /**
   * Identity is the path, not the content: two paths with the same bytes are two files. The write skips deduplication
   * so the second file is not merged into the first.
   */
  readonly pathIdentity?: true
}

type DurableWriteOutcome =
  | { readonly kind: "existing"; readonly receipt: EntryReceipt }
  | {
    readonly kind: "created"
    readonly receipt: EntryReceipt
    readonly entryId: string
    readonly prepared: PreparedVersion
  }

function writeIdentityRequest(request: DurableWriteRequest): DurableWriteRequest {
  return { ...request, input: captureInputIdentity(request.input) }
}

export function creationFingerprint(operation: EntryWriteOperation): string {
  // A delegated RSS write and the owner can replay the same request. The authenticated author is a server-side fact,
  // not caller input, so it is excluded from the fingerprint. So is `edit` (`version-edit.ts`): the server derives it
  // from the bytes, and a retry landing on an engine version that does not record it must still match.
  const metadata = operation.metadata === undefined ? undefined : { ...operation.metadata, actor: undefined, edit: undefined }
  return createHash("sha256").update(JSON.stringify({ request: writeIdentityRequest(operation.request), metadata })).digest("hex")
}

async function transactionReceipt(tx: Transaction, row: EntryRow, versionCreated: boolean): Promise<EntryReceipt> {
  const versionId = row.latest_version_id ?? ""
  if (versionId === "") return { ...receiptFor(row, undefined, versionId), version_created: versionCreated }
  const version = await tx.query<VersionRow>("SELECT * FROM versions WHERE id = $1", [versionId])
  return { ...receiptFor(row, version.rows[0], versionId), version_created: versionCreated }
}

type WriteShape = {
  readonly hash: string
  readonly tier: ProcessingTier
  readonly confirmed: boolean
}

/**
 * Shared exit when an idempotency key matches an existing entry.
 *
 * Reached from the SELECT at the start of the transaction and from the read-back after an INSERT conflict. Both must
 * behave identically: the same key with a different input is always 409.
 */
async function acceptExistingEntry(
  tx: Transaction,
  operation: EntryWriteOperation,
  row: EntryRow,
  shape: WriteShape,
  policy?: EntryWritePolicy,
): Promise<DurableWriteOutcome> {
  await operation.assertLedgerPending?.(tx)
  if (policy !== undefined) {
    await lockEntryWriteTarget(policy, { entryId: row.id, spaceId: operation.authority!.spaceId, includeDeleted: true })
    // Compares against the input of the original creation, which later versions do not rewrite. A capture without the
    // field keeps the earlier idempotency contract.
    const original = (await tx.query<{ fingerprint: string }>(`SELECT c.provenance->>'creation_fingerprint' AS fingerprint
      FROM versions v JOIN captures c ON c.version_id = v.id
      WHERE v.entry_id = $1 AND c.provenance ? 'creation_fingerprint'
      ORDER BY v.created_at, v.id LIMIT 1`, [row.id])).rows[0]
    if (original !== undefined && original.fingerprint !== creationFingerprint(operation)) {
      throw new EngineError("conflict", 409, "idempotency_key already used with different write metadata", "idempotency_key")
    }
  }
  if (row.input_hash !== shape.hash || row.tier !== shape.tier || row.memory_confirmed !== shape.confirmed) {
    throw new EngineError(
      "conflict",
      409,
      "idempotency_key already used with a different input or tier",
      "idempotency_key",
    )
  }
  await operation.relation?.link(tx, {
    entryId: row.id,
    ...(row.latest_version_id === null ? {} : { versionId: row.latest_version_id }),
    tier: row.tier,
    memoryConfirmed: row.memory_confirmed,
  })
  return { kind: "existing", receipt: await transactionReceipt(tx, row, true) }
}

async function writeDurableEntry(engine: Engine, operation: EntryWriteOperation): Promise<EntryReceipt> {
  const actor = operation.authority?.actor ?? operation.actor
  const intent = readAuthorizedWrite(operation.authorization)
  assertRequestedTier(operation.request, intent)
  const requestInput = operation.request.input
  if (intent.tier === "footprint") {
    if (operation.relation !== undefined) {
      throw new EngineError("forbidden", 403, "review relations cannot authorize footprint writes", "write_intent")
    }
    if (intent.tenant_id !== engine.tenant) {
      throw new EngineError("forbidden", 403, "footprint tenant does not match the engine tenant", "tenant_id")
    }
    // Footprints use a separate store (`FootprintStore`) without captures, so an external object cannot be written on
    // this path.
    if (requestInput.kind === "object" || requestInput.kind === "native-note" || requestInput.kind === "bytes") {
      throw new EngineError("forbidden", 403, "footprint writes cannot originate from an uploaded object", "input")
    }
    const footprint = await engine.footprints.write({ ...operation.request, input: requestInput }, intent)
    return {
      version_created: true,
      entry_id: footprint.entryId,
      version_id: footprint.versionId,
      status: "published",
      effective: true,
      trace_id: newId("trc"),
      current_version_id: footprint.versionId,
      latest_version_id: footprint.versionId,
      latest_version_status: "published",
    }
  }

  const hash = inputHash(requestInput)
  const confirmed = memoryIsConfirmed(intent)
  assertEmbedderReadyForWrite(engine, intent.tier, confirmed)
  let pendingVersion: PreparedVersion | undefined = operation.preparedVersion
  let resolvedInput = requestInput
  const preparationRequired = Symbol("authorized-entry-preparation")
  let outcome: DurableWriteOutcome
  const write = () => engine.db.transaction(async (tx): Promise<DurableWriteOutcome> => {
      // Chunks embedded by the near-duplicate check in this transaction, handed to the index stage after the version is
      // written. Each transaction retry starts empty.
      const dedupe: { embedded?: EmbeddedTexts } = {}
      const policy = operation.authority === undefined ? undefined
        : await beginEntryWriteAuthority(tx, engine, operation.authority.actor, "write")
      if (policy !== undefined) {
        if (operation.request.idempotency_key !== undefined) {
          await acquireAdvisoryXactLock(tx, ["authorized-entry-create", engine.tenant, operation.request.idempotency_key])
        }
      }
      // Another completion may have committed while waiting for the idempotency lock. Let the ledger decide on a replay
      // first, so a completed entry that has moved to another valid Space is not rejected against the stale pending
      // Space.
      await operation.assertLedgerPending?.(tx)
      if (policy !== undefined) {
        await lockEntryWriteTarget(policy, { spaceId: operation.authority!.spaceId })
      }
      await operation.relation?.authorize(tx, hash)
      const shape: WriteShape = { hash, tier: intent.tier, confirmed }
      if (operation.request.idempotency_key !== undefined) {
        const existing = await tx.query<EntryRow>(
          "SELECT * FROM entries WHERE tenant = $1 AND idempotency_key = $2",
          [engine.tenant, operation.request.idempotency_key],
        )
        const row = existing.rows[0]
        if (row !== undefined && !row.deleted) return acceptExistingEntry(tx, operation, row, shape, policy)
        // The key is held by a tombstone. A deleted entry no longer claims its key: the key is detached and the request
        // is handled as a new write, instead of returning a receipt for content that is gone. The tombstone itself is
        // unchanged and can still be restored, without the key.
        if (row !== undefined) {
          await tx.query("UPDATE entries SET idempotency_key = NULL, updated_at = now() WHERE id = $1", [row.id])
        }
      }

      if (operation.request.options?.dedupe !== false) {
        // Dedupe is check-then-insert and (tenant, input_hash, tier, memory_confirmed) cannot have a unique constraint,
        // because callers may turn dedupe off to write a second entry with the same content (tier-promotion.ts).
        //
        // A transaction-level advisory lock serializes concurrent writes of the same content instead. Without it both
        // would read "no duplicate" and create two identical entries.
        await acquireAdvisoryXactLock(tx, [
          "entry-dedupe",
          engine.tenant,
          hash,
          intent.tier,
          String(confirmed),
        ])
        const duplicate = await tx.query<EntryRow>(
          `SELECT * FROM entries
            WHERE tenant = $1 AND input_hash = $2 AND tier = $3 AND memory_confirmed = $4
              AND deleted = FALSE
            ORDER BY created_at DESC LIMIT 1`,
          [engine.tenant, hash, intent.tier, confirmed],
        )
        const row = duplicate.rows[0]
        if (row !== undefined) {
          await operation.relation?.link(tx, {
            entryId: row.id,
            tier: row.tier,
            memoryConfirmed: row.memory_confirmed,
          })
          return {
            kind: "existing",
            receipt: { ...(await transactionReceipt(tx, row, false)), deduped: true },
          }
        }
      }

      if (policy !== undefined) {
        // One Space-local critical section for identity/filename/near-duplicate check then write.
        // The existing policy has already fenced lifecycle, principal, grant and Space authority.
        await acquireAdvisoryXactLock(tx, ["authorized-entry-dedupe", engine.tenant, operation.authority!.spaceId])
        const actor = operation.authority!.actor
        const key = `entry-create:${createHash("sha256").update(JSON.stringify([operation.authority!.spaceId, actor.delegation?.grantId ?? actor.entryDelegation?.grantId ?? null, operation.request.idempotency_key ?? hash])).digest("hex")}`
        const decision = await beginIdempotentCommand(tx, { auth: { tenant_id: engine.tenant, principal_id: actor.principalId },
          key, operation: "entry:create-deduplication", input: { request: writeIdentityRequest(operation.request), metadata: operation.metadata }, responseSchema: DurableEntryReceiptSchema })
        if (decision.kind === "replay") {
          await lockEntryWriteTarget(policy, { entryId: decision.body.entry_id, spaceId: operation.authority!.spaceId })
          return { kind: "existing", receipt: decision.body }
        }
        // The first pass only checks authorization and replay, then rolls back, so preparing the original holds no
        // Space, grant or idempotency lock. The second pass rechecks from the same authority entry point; the earlier
        // authorization snapshot must not carry into the commit.
        if (pendingVersion === undefined) throw preparationRequired
        const prepared = pendingVersion
        await authorizeGeneratedSources(tx, engine.tenant, actor, operation.metadata?.sources)
        const duplicate = operation.pathIdentity === true ? undefined : await findWriteDuplicate(tx, engine, { actor, spaceId: operation.authority!.spaceId,
          source: operation.request.source, captureInput: resolvedInput, prepared, onEmbedded: (embedded) => { dedupe.embedded = embedded },
          ...(operation.metadata === undefined ? {} : { metadata: operation.metadata }) })
        if (duplicate !== undefined) {
          assertDuplicateResolution(operation.metadata?.duplicateResolution, duplicate)
          const row = (await lockEntryWriteTarget(policy, { entryId: duplicate.row.id, spaceId: operation.authority!.spaceId }))!
          if (row.latest_version_id !== duplicate.row.version_id) throw new EngineError("conflict", 409, "Duplicate changed during write")
          const deduplicated: DeduplicatedInto = { entry_id: row.id, version_id: duplicate.row.version_id, reason: duplicate.reason }
          const confirmation = !duplicate.identical && duplicate.reason === "near_duplicate"
            && versionAuthorship(actor).kind !== "agent" && operation.metadata?.duplicateResolution?.action !== "replace"
          if ((duplicate.identical && await sameGeneratedSources(tx, duplicate.row.version_id, operation.metadata?.sources)) || confirmation) {
            const receipt = { ...(await transactionReceipt(tx, row, false)), deduplicated_into: deduplicated,
              ...(confirmation ? { needs_confirmation: true } : {}) }
            if (!confirmation) {
              await operation.ledger?.(tx, { entryId: row.id, versionId: duplicate.row.version_id, versionCreated: false, deduplicatedInto: deduplicated })
              await operation.relation?.link(tx, { entryId: row.id, versionId: duplicate.row.version_id, tier: row.tier, memoryConfirmed: row.memory_confirmed })
              await completeIdempotentCommand({ tx, decision, status: 202, body: receipt })
            }
            return { kind: "existing", receipt }
          }
          const updated = await updateEntryWithAuthority(engineInTransaction(engine, tx), {
            actor, entryId: row.id, declaredSpaceId: operation.authority!.spaceId,
            authorization: operation.authorization, preparedVersion: prepared,
            metadata: { ...operation.metadata, operation: "replace" },
            request: { operation: "replace", base_version_id: duplicate.row.version_id, input: resolvedInput,
              source: { source_type: operation.request.source?.source_type ?? row.source_type, tier: "knowledge",
                ...(operation.request.source?.external_id === undefined ? {} : { external_id: operation.request.source.external_id }),
                ...(operation.request.source?.canonical_url === undefined ? {} : { canonical_url: operation.request.source.canonical_url }) } },
            ...(operation.ledger === undefined ? {} : { ledger: async (ledgerTx, written) => operation.ledger!(ledgerTx,
              { ...written, deduplicatedInto: { ...deduplicated, version_id: written.versionId } }) }),
          })
          if (updated === undefined) throw new EngineError("not_found", 404, "Entry not found")
          if (dedupe.embedded !== undefined && updated.version_id === prepared.id) {
            await storeEmbeddingHandoff(tx, { tenant: engine.tenant, versionId: prepared.id, model: engine.embedder.model, embedded: dedupe.embedded })
          }
          const receipt = { ...updated, deduplicated_into: { ...deduplicated, version_id: updated.version_id } }
          await operation.relation?.link(tx, { entryId: row.id, versionId: updated.version_id,
            ...(updated.proposal === undefined ? {} : { proposalId: updated.proposal.proposal_id }), tier: row.tier, memoryConfirmed: row.memory_confirmed })
          await completeIdempotentCommand({ tx, decision, status: 202, body: receipt })
          return { kind: "created", entryId: row.id, prepared, receipt }
        }
        if (operation.metadata?.duplicateResolution?.action === "replace") {
          throw new EngineError("conflict", 409, "Duplicate target is no longer available", "duplicate_resolution")
        }
      }

      const entryId = newId("ent")
      const source = operation.request.source
      const spaceId = await requiredSpaceId(tx, engine.tenant, source?.collection_id)
      // `entries_idem_uq` guarantees key uniqueness; on conflict the row is read back instead of throwing, because
      // another connection can commit the same key between the SELECT above and this INSERT.
      //
      // This is sound under READ COMMITTED: the speculative insert of ON CONFLICT waits for the other transaction, and
      // the read-back is a new statement with a new snapshot.
      const inserted = await tx.query<{ readonly id: string }>(
        `INSERT INTO entries
           (id, tenant, collection_id, source_id, source_type, external_id, canonical_url,
            occurred_at, idempotency_key, input_hash, tier, write_intent, memory_confirmed, owner_actor)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
         ON CONFLICT (tenant, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
         RETURNING id`,
        [
          entryId,
          engine.tenant,
          spaceId,
          null,
          source?.source_type ?? "api",
          source?.external_id ?? null,
          source?.canonical_url ?? null,
          source?.occurred_at ?? null,
          operation.request.idempotency_key ?? null,
          hash,
          intent.tier,
          intent.intent,
          confirmed,
          versionAuthorship(actor).kind === "agent" ? `agent:${versionAuthorship(actor).ref}` : "user",
        ],
      )
      if (inserted.rows[0] === undefined) {
        const winner = await tx.query<EntryRow>(
          "SELECT * FROM entries WHERE tenant = $1 AND idempotency_key = $2",
          [engine.tenant, operation.request.idempotency_key ?? null],
        )
        const row = winner.rows[0]
        // A conflict can only come from that unique index, so the read-back must find a row. If it does not, the index
        // and this INSERT no longer agree, and that must fail loudly.
        if (row === undefined) {
          throw new EngineError("internal_error", 500, "idempotency conflict without a conflicting row")
        }
        return acceptExistingEntry(tx, operation, row, shape, policy)
      }

      await attachAgentMemory(tx, { tenant: engine.tenant, spaceId, entryId, sourceType: source?.source_type ?? "api",
        ...(operation.metadata === undefined ? {} : { metadata: operation.metadata }),
        ...(actor === undefined ? {} : { actor }) })
      // The original is written to L0 after the INSERT: on a concurrent same-key conflict it must not be written at
      // all, or unclaimed bytes would remain in L0.
      const prepared = pendingVersion ?? await prepareVersion(engine, requestInput)
      pendingVersion = prepared
      const provenance = {
        source_type: source?.source_type ?? "api",
        tier: intent.tier,
        write_intent: intent.intent,
        ...(intent.tier === "memory" && intent.review_id !== undefined ? { review_id: intent.review_id } : {}),
        ...(source?.canonical_url === undefined ? {} : { canonical_url: source.canonical_url }),
        ...(source?.external_id === undefined ? {} : { external_id: source.external_id }),
        ...versionMetadataProvenance(operation.metadata),
        ...(policy === undefined ? {} : { creation_fingerprint: creationFingerprint(operation) }),
        written_at: new Date().toISOString(),
      }
      await writePreparedVersion(tx, engine, { entryId, version: prepared, provenance,
        ...(operation.metadata?.sources === undefined ? {} : { sources: operation.metadata.sources }),
        ...(actor === undefined ? {} : { sourceActor: actor }),
        authorship: versionAuthorship(actor, operation.metadata?.authorRef) })
      if (dedupe.embedded !== undefined) {
        await storeEmbeddingHandoff(tx, { tenant: engine.tenant, versionId: prepared.id, model: engine.embedder.model, embedded: dedupe.embedded })
      }
      // Enqueued in the same transaction as the version write; enqueueing after commit could leave a version that
      // nothing advances.
      await enqueuePreparedVersion(tx, { tenant: engine.tenant, entryId, prepared })
      // The ledger write-back runs after enqueueing: it looks up the parse job by version.
      await operation.ledger?.(tx, { entryId, versionId: prepared.id, versionCreated: true })
      await operation.relation?.link(tx, { entryId, versionId: prepared.id, tier: intent.tier, memoryConfirmed: confirmed })
      const entryResult = await tx.query<EntryRow>("SELECT * FROM entries WHERE id = $1 AND tenant = $2", [
        entryId,
        engine.tenant,
      ])
      const entry = entryResult.rows[0]
      if (entry === undefined) throw new EngineError("internal_error", 500, "entry vanished after insert")
      return {
        kind: "created",
        receipt: await transactionReceipt(tx, entry, true),
        entryId,
        prepared,
      }
    })
  try {
    try {
      outcome = await write()
    } catch (error) {
      if (error !== preparationRequired) throw error
      // URL-only imports compare the fetched source, using the existing SSRF-protected transport.
      resolvedInput = requestInput.kind === "url" && requestInput.html === undefined
        ? { ...requestInput, html: await engine.snapshotter.fetchPageHtml(requestInput.url) } : requestInput
      pendingVersion = await prepareVersion(engine, resolvedInput)
      outcome = await write()
    }
  } catch (error) {
    if (pendingVersion !== undefined && operation.preparedVersion === undefined) await discardPreparedVersion(engine, pendingVersion)
    throw error
  }

  switch (outcome.kind) {
    case "existing":
      // `assertLedgerPending` already turns a completed upload into a receipt replay. A pending ledger that matches an
      // existing entry means the two stored facts disagree; do not report the claim as successful.
      if (operation.assertLedgerPending !== undefined && outcome.receipt.deduplicated_into === undefined) {
        throw new EngineError("internal_error", 500, "ledger-backed write matched an existing entry")
      }
      if (pendingVersion !== undefined && operation.preparedVersion === undefined) await discardPreparedVersion(engine, pendingVersion)
      return outcome.receipt
    case "created":
      return outcome.receipt
    default:
      return assertNever(outcome)
  }
}

export async function createEntry(
  engine: Engine,
  request: CreateEntryRequest,
  authorization: ServerWriteAuthorization,
  metadata?: VersionWriteMetadata,
): Promise<EntryReceipt> {
  return writeDurableEntry(engine, {
    request,
    authorization,
    ...(metadata === undefined ? {} : { metadata }),
  })
}

/** The authenticated host supplies a stable target; generic capture/ledger callers stay unchanged. */
export function createEntryWithAuthority(engine: Engine, command: {
  readonly request: DurableWriteRequest
  readonly authorization: ServerWriteAuthorization
  readonly metadata?: VersionWriteMetadata
  readonly actor: EntryWriteActor
  readonly ledger?: DurableWriteLedger
  readonly preparedVersion?: PreparedVersion
  /** Settles an internal import checkpoint atomically with the entry. Public requests cannot pass this hook. */
  readonly relation?: EntryTransactionRelation
  readonly pathIdentity?: true
}): Promise<EntryReceipt> {
  return writeAuthorizedEntry(engine, command)
}

function writeAuthorizedEntry(engine: Engine, command: {
  readonly request: DurableWriteRequest
  readonly authorization: ServerWriteAuthorization
  readonly metadata?: VersionWriteMetadata
  readonly actor: EntryWriteActor
  readonly relation?: EntryTransactionRelation
  readonly ledger?: DurableWriteLedger
  readonly assertLedgerPending?: (tx: Transaction) => Promise<void>
  readonly preparedVersion?: PreparedVersion
  readonly pathIdentity?: true
}): Promise<EntryReceipt> {
  // Cloud captures use principal-scoped idempotency, never tenant-wide content deduplication.
  // Reject unsupported port use before locking a Space ahead of the generic dedupe advisory.
  if (command.request.options?.dedupe !== false) {
    throw new EngineError("validation_error", 422, "Authorized Entry writes require dedupe:false", "options.dedupe")
  }
  const spaceId = command.request.source?.collection_id
  if (typeof spaceId !== "string" || spaceId === "") {
    throw new EngineError("validation_error", 422, "Entry write requires a Space", "space_id")
  }
  if (readAuthorizedWrite(command.authorization).tier !== "knowledge") {
    throw new EngineError("forbidden", 403, "Entry authority only accepts knowledge writes")
  }
  return writeDurableEntry(engine, {
    request: command.request,
    authorization: command.authorization,
    ...(command.metadata === undefined ? {} : { metadata: command.metadata }),
    ...(command.preparedVersion === undefined ? {} : { preparedVersion: command.preparedVersion }),
    ...(command.relation === undefined ? {} : { relation: command.relation }),
    ...(command.ledger === undefined ? {} : { ledger: command.ledger }),
    ...(command.assertLedgerPending === undefined ? {} : { assertLedgerPending: command.assertLedgerPending }),
    ...(command.pathIdentity === undefined ? {} : { pathIdentity: command.pathIdentity }),
    authority: { actor: command.actor, spaceId },
  })
}

/**
 * Embedded-host write boundary. Unlike the public HTTP request type, this accepts the
 * server-constructed external-object capture after the host has authenticated the caller and
 * resolved the opaque object reference. It deliberately does not expose ledger or relation hooks.
 */
export async function createDurableEntry(
  engine: Engine,
  request: DurableWriteRequest,
  authorization: ServerWriteAuthorization,
  metadata?: VersionWriteMetadata,
): Promise<EntryReceipt> {
  return writeDurableEntry(engine, {
    request,
    authorization,
    ...(metadata === undefined ? {} : { metadata }),
  })
}

/**
 * Creates an entry and writes back the initiator's ledger in the same transaction. Used by direct uploads
 * (`cloud-api/resources/upload-ingest.ts`).
 */
export async function createEntryWithLedger(
  engine: Engine,
  operation: {
    readonly request: DurableWriteRequest
    readonly authorization: ServerWriteAuthorization
    readonly metadata: VersionWriteMetadata
    readonly ledger: DurableWriteLedger
    readonly actor: EntryWriteActor
    readonly assertLedgerPending: (tx: Transaction) => Promise<void>
  },
): Promise<EntryReceipt> {
  return writeAuthorizedEntry(engine, operation)
}

export async function createEntryWithRelation(
  engine: Engine,
  operation: {
    readonly request: CreateEntryRequest
    readonly authorization: ServerWriteAuthorization
    readonly relation: EntryTransactionRelation
    readonly metadata?: VersionWriteMetadata
    readonly actor?: EntryWriteActor
  },
): Promise<EntryReceipt> {
  return writeDurableEntry(engine, operation)
}
