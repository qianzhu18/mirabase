import type { Transaction } from "@mirabase/database"
import { z } from "zod"

import { recordGovernanceEvent } from "../access/access-events.js"
import type { AuthContext } from "../access/auth/model.js"
import { scopeEngine } from "../access/tenant-scope.js"
import type { Engine } from "../engine.js"
import { EngineError } from "../engine-error.js"
import { authorizeMemoryConfirmation } from "../authority/tier-policy.js"
import { createEntryWithRelation } from "../entries/entry-create.js"
import { dualWriteSemanticKernel } from "../consolidation/semantic-kernel.js"
import { publishClaimLink } from "../consolidation/claim-links.js"
import { hashParts } from "../processing/lineage-hash.js"
import { writeAccountMemoryProvenance } from "../memory/provenance.js"
import { newId } from "../ids.js"
import type { CreateMemoryCandidateRequest, MemoryCandidate } from "../contracts/memory-candidate-contract.js"
import { candidateView, type CandidateRow } from "./memory-candidate-store.js"
import { beginWriteAuthority, sealWriteActor } from "../authority/write-authority.js"
import { discoverCandidateScope, lockCandidateSupports } from "./memory-candidate-authority.js"
import {
  ACCOUNT_MEMORY_KINDS,
  CreateAccountMemoryRequestSchema,
  ListAccountMemoryRequestSchema,
  type AccountMemory,
  type AccountMemoryList,
  type CreateAccountMemoryRequest,
  type ListAccountMemoryRequest,
} from "./contract.js"
import {
  ACCOUNT_MEMORY_SOURCE_TYPE,
  authorizeAccountMemory,
  canonicalJson,
  liveMemorySourcesPredicate,
  lockMemorySources,
  memoryNotFound,
  memoryRow,
  readMemoryView,
  accountMemorySourceEntryIds,
  accountMemorySourceReferencesEntry,
  lockAccountMemory,
  type AccountMemoryRow,
} from "./store.js"
import { sensitiveAccountMemoryCategory } from "./sensitivity.js"
import { normalizeApplicabilityCues } from "../memory-model/applicability-cues.js"

export function initialAccountMemoryStatus(input: CreateAccountMemoryRequest): "active" | "candidate" {
  if (input.source.kind === "usage" || input.source.kind === "external_agent" || input.mode === "inferred") return "candidate"
  if (input.mode === "explicit") return "active"
  if (
    input.mode === "selected" &&
    ["role", "project", "preference", "first_screen_pin", "ask_less"].includes(input.kind)
  )
    return "active"
  if (
    input.mode === "interview" &&
    ["interview_answer", "project", "commitment"].includes(input.kind) &&
    input.source.kind === "interview"
  )
    return "active"
  return "candidate"
}

function validateWrite(input: CreateAccountMemoryRequest, external: boolean): CreateAccountMemoryRequest {
  const sensitiveCategory = sensitiveAccountMemoryCategory(
    [input.text, input.source.quote, JSON.stringify(input.value ?? {}),
      input.source.kind === "usage" ? JSON.stringify(input.source.evidence) : ""].join("\n"),
  )
  if (input.source.kind === "external_agent" && !external) {
    throw new EngineError("forbidden", 403, "External memories must enter through mira.memory_candidate", "source.kind")
  }
  if (input.source.kind === "inference" && input.mode !== "inferred") {
    throw new EngineError("validation_error", 422, "Inference provenance always requires candidate review", "mode")
  }
  if ((input.sensitive || sensitiveCategory !== null) && (input.mode === "inferred" || input.source.kind === "usage" || external)) {
    throw new EngineError("validation_error", 422, "Sensitive memories cannot be inferred", "sensitive")
  }
  if (input.kind === "person" && (input.mode === "inferred" || input.source.kind === "inference" || input.source.kind === "usage" || external)) {
    throw new EngineError(
      "validation_error",
      422,
      "Memories about other people require the user's own statement",
      "kind",
    )
  }
  if (
    input.valid_to != null &&
    Date.parse(input.valid_to) <= (input.valid_from === undefined ? Date.now() : Date.parse(input.valid_from))
  ) {
    throw new EngineError("validation_error", 422, "valid_to must be after valid_from", "valid_to")
  }
  return sensitiveCategory === null ? input : { ...input, sensitive: true }
}

function parseAccountMemoryInput(value: unknown): CreateAccountMemoryRequest {
  const parsed = CreateAccountMemoryRequestSchema.safeParse(value)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    throw new EngineError(
      "validation_error",
      422,
      issue?.message ?? "Invalid account memory input",
      issue?.path.join(".") || undefined,
    )
  }
  return parsed.data
}

async function accountEvidenceSpace(tx: Transaction, auth: AuthContext): Promise<string> {
  const id = `col_am_${hashParts([auth.tenant_id, auth.principal_id]).slice(0, 32)}`
  await tx.query(
    `INSERT INTO collections (id, tenant, name, metadata, owner_principal_id, is_default, state)
      VALUES ($1, $2, 'Account memory evidence', $3::jsonb, $4, FALSE, 'active')
      ON CONFLICT (id) DO NOTHING`,
    [
      id,
      auth.tenant_id,
      JSON.stringify({ account_memory: true, account_principal_id: auth.principal_id }),
      auth.principal_id,
    ],
  )
  const row = (
    await tx.query<{ readonly id: string }>(
      `SELECT id FROM collections WHERE tenant = $1 AND id = $2 AND owner_principal_id = $3
      AND metadata->>'account_memory' = 'true' AND metadata->>'account_principal_id' = $3
      AND deleted = FALSE AND state = 'active'`,
      [auth.tenant_id, id, auth.principal_id],
    )
  ).rows[0]
  if (row === undefined) throw new EngineError("conflict", 409, "Account evidence Space is unavailable")
  return row.id
}

function inputHash(input: CreateAccountMemoryRequest): string {
  return hashParts([canonicalJson(input)])
}

async function findIdempotent(
  tx: Transaction,
  auth: AuthContext,
  input: CreateAccountMemoryRequest,
): Promise<AccountMemoryRow | undefined> {
  const existing = (
    await tx.query<AccountMemoryRow>(
      "SELECT * FROM account_memory_items WHERE tenant = $1 AND principal_id = $2 AND idempotency_key = $3",
      [auth.tenant_id, auth.principal_id, hashParts([input.idempotency_key])],
    )
  ).rows[0]
  if (existing !== undefined) {
    if (existing.input_hash !== inputHash(input))
      throw new EngineError("conflict", 409, "idempotency_key was used with different input", "idempotency_key")
    if (existing.status === "forgotten")
      throw new EngineError("conflict", 409, "This memory was forgotten; use a new explicit request", "idempotency_key")
  }
  return existing
}

async function assertNotForgotten(
  engine: Engine,
  tx: Transaction,
  auth: AuthContext,
  input: CreateAccountMemoryRequest,
): Promise<void> {
  if (input.source.kind !== "usage" && (input.mode === "explicit" || input.mode === "selected")) return
  const forgotten = (
    await tx.query<{ readonly id: string }>(
      `SELECT id FROM account_memory_items WHERE tenant = $1 AND principal_id = $2
      AND forgotten_key = $3 AND status = 'forgotten' LIMIT 1`,
      [auth.tenant_id, auth.principal_id, engine.accountMemoryFingerprint(auth.tenant_id, auth.principal_id, input.kind, input.text)],
    )
  ).rows[0]
  if (forgotten !== undefined)
    throw new EngineError("conflict", 409, "This memory was forgotten and cannot be inferred again", "text")
}

async function insertMetadata(
  engine: Engine,
  tx: Transaction,
  auth: AuthContext,
  id: string,
  input: CreateAccountMemoryRequest,
  target: {
    readonly status: "candidate" | "active"
    readonly candidateId?: string
    readonly entryId?: string
    readonly factId?: string
    readonly claimId?: string
  },
): Promise<void> {
  await tx.query(
    `INSERT INTO account_memory_items (
      id,tenant,principal_id,kind,status,entry_id,fact_id,claim_id,candidate_id,provenance,value,
      confidence,valid_from,valid_to,sensitive,supersedes_id,undo_expires_at,forgotten_key,idempotency_key,input_hash
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11::jsonb,$12,
      COALESCE($13::timestamptz,now()),$14,$15,$16,
      CASE WHEN $5 = 'active' THEN now() + interval '30 minutes' ELSE NULL END,$17,$18,$19)`,
    [
      id,
      auth.tenant_id,
      auth.principal_id,
      input.kind,
      target.status,
      target.entryId ?? null,
      target.factId ?? null,
      target.claimId ?? null,
      target.candidateId ?? null,
      JSON.stringify(input.source),
      JSON.stringify(input.value ?? {}),
      input.confidence ?? (input.mode === "inferred" || input.source.kind === "usage" ? 0.5 : 1),
      input.valid_from ?? null,
      input.valid_to ?? null,
      input.sensitive ?? false,
      input.supersedes ?? null,
      engine.accountMemoryFingerprint(auth.tenant_id, auth.principal_id, input.kind, input.text),
      hashParts([input.idempotency_key]),
      inputHash(input),
    ],
  )
}

export async function insertAccountMemoryCandidate(
  engine: Engine,
  tx: Transaction,
  auth: AuthContext,
  input: CreateAccountMemoryRequest,
  candidate?: { readonly candidateId: string; readonly title: string },
): Promise<string> {
  const existing = await findIdempotent(tx, auth, input)
  if (existing !== undefined) return existing.id
  await assertNotForgotten(engine, tx, auth, input)
  await lockMemorySources(tx, auth, input.source)
  if (input.supersedes !== undefined) await assertSupersedeTarget(tx, auth, input)
  const id = `mem_${hashParts([newId("mcd")]).slice(0, 32)}`
  const candidateId = candidate?.candidateId ?? newId("mcd")
  if (candidate === undefined)
    await tx.query(
      `INSERT INTO memory_candidates (id,tenant,principal_id,title,content,source_reference,supporting_entry_ids,idempotency_key)
      VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8)`,
      [
        candidateId,
        auth.tenant_id,
        auth.principal_id,
        `Account ${input.kind}`,
        input.text,
        input.source.quote,
        JSON.stringify(accountMemorySourceEntryIds(input.source)),
        `account-memory:${input.idempotency_key}`,
      ],
    )
  await insertMetadata(engine, tx, auth, id, input, { status: "candidate", candidateId })
  // Governance audit for the developer API. A no-op when the switch is off. An idempotent replay returns above and is
  // not recorded again.
  await recordGovernanceEvent(tx, engine, auth, { action: "memory.create", resourceKind: "memory", resourceId: id })
  return id
}

async function assertSupersedeTarget(
  tx: Transaction,
  auth: AuthContext,
  input: CreateAccountMemoryRequest,
): Promise<AccountMemoryRow | undefined> {
  if (input.supersedes === undefined) return undefined
  const previous = await memoryRow(tx, auth, input.supersedes)
  if (
    previous.status !== "active" ||
    previous.superseded_by !== null ||
    previous.claim_id === null ||
    previous.kind !== input.kind
  ) {
    throw new EngineError(
      "conflict",
      409,
      "Only a current active memory of the same kind can be superseded",
      "supersedes",
    )
  }
  await readMemoryView(tx, auth, previous.id)
  if (
    previous.entry_id !== null &&
    (await accountMemorySourceReferencesEntry(tx, auth, input.source, previous.entry_id))
  ) {
    throw new EngineError("validation_error", 422, "A replacement cannot depend on the memory it supersedes", "source")
  }
  const from = input.valid_from === undefined ? Date.now() : Date.parse(input.valid_from)
  if (input.valid_from !== undefined && from > Date.now()) {
    throw new EngineError(
      "validation_error",
      422,
      "Future-dated replacement is not supported; remember it when effective",
      "valid_from",
    )
  }
  if (from < new Date(previous.valid_from).getTime()) {
    throw new EngineError("validation_error", 422, "Replacement cannot begin before the previous memory", "valid_from")
  }
  return previous
}

async function publishActiveMemory(
  engine: Engine,
  tx: Transaction,
  auth: AuthContext,
  id: string,
  input: CreateAccountMemoryRequest,
  entryId: string,
  candidateId?: string,
): Promise<void> {
  const previous = await assertSupersedeTarget(tx, auth, input)
  const factId = `fact_${id}`
  const fact = {
    id: factId,
    kind: input.kind,
    statement: input.text,
    status: "active" as const,
    reviewState: "confirmed",
    validFrom: input.valid_from ?? new Date().toISOString(),
    // An item kind is not a semantic role predicate. Leave kernel dimensions
    // untyped until actual structured evidence supplies all four ADR fields.
    // The capture is the immutable quoted evidence. Other source documents are
    // provenance/dependency pointers; a multi-document summary's single quote is
    // not attributed to every document merely because they were supplied together.
    sources: [{ rawEventId: entryId, quote: input.source.quote }],
  }
  await tx.query(
    `INSERT INTO facts (id,tenant,kind,statement,status,review_state,valid_from,sources)
      VALUES ($1,$2,$3,$4,'active','confirmed',$5,$6::jsonb)`,
    [fact.id, auth.tenant_id, fact.kind, fact.statement, fact.validFrom, JSON.stringify(fact.sources)],
  )
  await dualWriteSemanticKernel(tx, auth.tenant_id, [fact])
  // The anchor entry holds the quote; documents the memory was inferred from are dependency pointers.
  await writeAccountMemoryProvenance(tx, auth.tenant_id, {
    memoryId: id,
    anchorEntryId: entryId,
    quote: input.source.quote,
    sourceEntryIds: input.source.kind === "entry" ? [input.source.entry_id]
      : input.source.kind === "inference" || input.source.kind === "external_agent" ? input.source.entry_ids : [],
  })
  const claimId = (
    await tx.query<{ readonly id: string }>(
      "UPDATE claims SET valid_to = $3, confidence = $4 WHERE tenant = $1 AND source_fact_id = $2 AND recorded_to IS NULL RETURNING id",
      [auth.tenant_id, factId, input.valid_to ?? null, input.confidence ?? 1],
    )
  ).rows[0]?.id
  if (claimId === undefined) throw new EngineError("internal_error", 500, "Account memory has no evidence-backed claim")
  if (input.source.kind === "turn" || input.source.kind === "interview")
    await tx.query(
      "UPDATE observations SET actor = $3, content_role = 'authored' WHERE tenant = $1 AND entry_id = $2",
      [auth.tenant_id, entryId, auth.principal_id],
    )
  if (candidateId === undefined) {
    await insertMetadata(
      engine,
      tx,
      auth,
      id,
      { ...input, valid_from: fact.validFrom },
      { status: "active", entryId, factId, claimId },
    )
    // Keep idempotency fingerprint tied to the caller's input, not our default timestamp.
    await tx.query("UPDATE account_memory_items SET input_hash = $2 WHERE id = $1", [id, inputHash(input)])
  } else {
    await tx.query(
      `UPDATE account_memory_items SET status='active',entry_id=$2,fact_id=$3,claim_id=$4,
        valid_from=$5,undo_expires_at=now()+interval '30 minutes',updated_at=now() WHERE id=$1`,
      [id, entryId, factId, claimId, fact.validFrom],
    )
    const accepted = (
      await tx.query<{ readonly version_id: string; readonly job_id: string }>(
        `SELECT e.latest_version_id AS version_id,j.id AS job_id FROM entries e
        JOIN jobs j ON j.entry_id=e.id AND j.version_id=e.latest_version_id AND j.stage='parse'
        WHERE e.tenant=$1 AND e.id=$2`,
        [auth.tenant_id, entryId],
      )
    ).rows[0]
    if (accepted === undefined) throw new EngineError("internal_error", 500, "Memory source has no processing receipt")
    await tx.query(
      `UPDATE memory_candidates SET status='confirmed',confirmed_entry_id=$2,confirmed_version_id=$3,
        confirmed_job_id=$4,confirmed_at=now(),updated_at=now() WHERE id=$1`,
      [candidateId, entryId, accepted.version_id, accepted.job_id],
    )
  }
  if (previous !== undefined) {
    const closesAt =
      previous.valid_to === null || new Date(previous.valid_to).getTime() > Date.parse(fact.validFrom)
        ? fact.validFrom
        : new Date(previous.valid_to).toISOString()
    await tx.query("UPDATE claims SET valid_to=$3,recorded_to=now() WHERE tenant=$1 AND id=$2", [
      auth.tenant_id,
      previous.claim_id,
      closesAt,
    ])
    await tx.query("UPDATE facts SET status='superseded' WHERE tenant=$1 AND id=$2", [auth.tenant_id, previous.fact_id])
    await tx.query("UPDATE account_memory_items SET superseded_by=$2,valid_to=$3,updated_at=now() WHERE id=$1", [
      previous.id,
      id,
      closesAt,
    ])
    await tx.query("UPDATE account_memory_items SET predecessor_valid_to=$2 WHERE id=$1", [id, previous.valid_to])
    await publishClaimLink(tx, auth.tenant_id, {
      kind: "supersedes",
      subjectClaimId: claimId,
      objectClaimId: previous.claim_id!,
      rule: "declared@1",
      evidence: { sourceMemoryId: id, supersedesMemoryId: previous.id, sourceEntryId: entryId },
    })
  }
  const origins = accountMemorySourceEntryIds(input.source)
  if (origins.length > 0) {
    const sourceClaims = (
      await tx.query<{ readonly claim_id: string; readonly entry_id: string }>(
        `SELECT claim_id,entry_id FROM account_memory_items WHERE tenant=$1 AND principal_id=$2
        AND entry_id=ANY($3::text[]) AND status='active' AND claim_id IS NOT NULL ORDER BY id`,
        [auth.tenant_id, auth.principal_id, origins],
      )
    ).rows
    for (const sourceClaim of sourceClaims)
      await publishClaimLink(tx, auth.tenant_id, {
        kind: "derived_from",
        subjectClaimId: claimId,
        objectClaimId: sourceClaim.claim_id,
        rule: "declared@1",
        evidence: { sourceEntryId: sourceClaim.entry_id, derivedMemoryId: id },
      })
  }
  // Confirming a candidate is a review; a write with `supersedes` is a correction whose resource is the corrected
  // memory, as for entries and facts; anything else is a create. Callers reach this only when the row is not yet in
  // effect, so a replay is not recorded twice.
  await recordGovernanceEvent(tx, engine, auth, candidateId !== undefined
    ? { action: "memory.review", resourceKind: "memory", resourceId: id }
    : input.supersedes !== undefined
      ? { action: "memory.correct", resourceKind: "memory", resourceId: input.supersedes }
      : { action: "memory.create", resourceKind: "memory", resourceId: id })
}

async function activateAccountMemory(
  engine: Engine,
  auth: AuthContext,
  input: CreateAccountMemoryRequest,
  candidate?: AccountMemoryRow,
  options: AccountMemoryWriteOptions = {},
): Promise<AccountMemory> {
  const scoped = scopeEngine(engine, auth)
  const preparation = await scoped.db.transaction(async (tx) => {
    await authorizeAccountMemory(tx, auth, true)
    const existing =
      candidate === undefined ? await findIdempotent(tx, auth, input) : await memoryRow(tx, auth, candidate.id)
    if (candidate !== undefined && existing?.status !== "candidate" && existing?.status !== "active") {
      throw new EngineError("conflict", 409, "Memory candidate is no longer pending", "memory_id")
    }
    if (existing !== undefined && existing.status !== "candidate") return { replay: existing.id } as const
    if (candidate === undefined && existing !== undefined) return { replay: existing.id } as const
    await assertNotForgotten(scoped, tx, auth, input)
    await lockMemorySources(tx, auth, input.source)
    await assertSupersedeTarget(tx, auth, input)
    return {
      spaceId: await accountEvidenceSpace(tx, auth),
      id: candidate?.id ?? `mem_${hashParts([auth.tenant_id, auth.principal_id, input.idempotency_key]).slice(0, 32)}`,
    } as const
  })
  if ("replay" in preparation) return readAccountMemory(scoped, auth, preparation.replay)
  const id = preparation.id
  await createEntryWithRelation(scoped, {
    request: {
      input: { kind: "content", content: input.source.quote },
      source: { source_type: ACCOUNT_MEMORY_SOURCE_TYPE, collection_id: preparation.spaceId, tier: "memory" },
      options: { dedupe: false },
      idempotency_key: `account-memory:${auth.principal_id}:${id}`,
    },
    authorization: authorizeMemoryConfirmation(id),
    metadata: {
      title: "Account memory", operation: "create",
      ...(options.appliesWhen === undefined ? {} : { appliesWhen: normalizeApplicabilityCues(options.appliesWhen) }),
    },
    relation: {
      authorize: async (tx) => {
        await authorizeAccountMemory(tx, auth, true)
        // The preflight transaction has committed. A candidate may have claimed
        // this key with its different ID before the active Entry transaction.
        if (candidate === undefined) await findIdempotent(tx, auth, input)
        const current = (
          await tx.query<AccountMemoryRow>(
            "SELECT * FROM account_memory_items WHERE tenant=$1 AND principal_id=$2 AND id=$3",
            [auth.tenant_id, auth.principal_id, id],
          )
        ).rows[0]
        if (candidate === undefined && current !== undefined && current.input_hash !== inputHash(input)) {
          throw new EngineError("conflict", 409, "idempotency_key was used with different input", "idempotency_key")
        }
        if (candidate !== undefined && current?.status !== "candidate" && current?.status !== "active")
          throw new EngineError("conflict", 409, "Memory candidate is no longer pending")
        if (current?.status === "active") return
        await assertNotForgotten(scoped, tx, auth, input)
        await lockMemorySources(tx, auth, input.source)
        await assertSupersedeTarget(tx, auth, input)
      },
      link: async (tx, target) => {
        const existing = (
          await tx.query<AccountMemoryRow>(
            "SELECT * FROM account_memory_items WHERE tenant=$1 AND principal_id=$2 AND id=$3",
            [auth.tenant_id, auth.principal_id, id],
          )
        ).rows[0]
        if (existing?.status === "active") return
        await publishActiveMemory(scoped, tx, auth, id, input, target.entryId, candidate?.candidate_id ?? undefined)
      },
    },
  })
  return readAccountMemory(scoped, auth, id)
}

/**
 * What a write may add beyond the memory itself. `appliesWhen`: the writer's "applies when" cues
 * (`memory-model/applicability-cues.ts`), stored with the evidence entry's version. They are not part of the input the
 * idempotency key covers: a retry with other cues replays the first write. A candidate keeps none; it is confirmed
 * later without them.
 */
export type AccountMemoryWriteOptions = { readonly appliesWhen?: readonly string[] }

export async function createAccountMemory(
  engine: Engine,
  auth: AuthContext,
  value: CreateAccountMemoryRequest,
  options: AccountMemoryWriteOptions = {},
): Promise<AccountMemory> {
  const input = validateWrite(parseAccountMemoryInput(value), false)
  if (initialAccountMemoryStatus(input) === "active") return activateAccountMemory(engine, auth, input, undefined, options)
  const scoped = scopeEngine(engine, auth)
  const id = await scoped.db.transaction(async (tx) => {
    await authorizeAccountMemory(tx, auth, true)
    return insertAccountMemoryCandidate(scoped, tx, auth, input)
  })
  return readAccountMemory(scoped, auth, id)
}

export async function readAccountMemory(engine: Engine, auth: AuthContext, id: string): Promise<AccountMemory> {
  const scoped = scopeEngine(engine, auth)
  return scoped.db.transaction(async (tx) => {
    await authorizeAccountMemory(tx, auth, false)
    return readMemoryView(tx, auth, id)
  })
}

export async function confirmAccountMemory(engine: Engine, auth: AuthContext, id: string): Promise<AccountMemory> {
  const scoped = scopeEngine(engine, auth)
  const current = await scoped.db.transaction(async (tx) => {
    await authorizeAccountMemory(tx, auth, true)
    const row = await memoryRow(tx, auth, id)
    if (row.status === "rejected" || row.status === "forgotten")
      throw new EngineError("conflict", 409, "Memory candidate is no longer pending")
    const view = await readMemoryView(tx, auth, id)
    return { row, view }
  })
  if (current.row.status === "active") return current.view
  const view = current.view
  return activateAccountMemory(
    scoped,
    auth,
    {
      kind: view.kind,
      text: view.text,
      value: view.value,
      source: view.source,
      mode: "inferred",
      valid_from: view.valid_from,
      ...(view.valid_to === null ? {} : { valid_to: view.valid_to }),
      confidence: view.confidence,
      sensitive: view.sensitive,
      idempotency_key: current.row.idempotency_key,
      ...(current.row.supersedes_id === null ? {} : { supersedes: current.row.supersedes_id }),
    },
    current.row,
  )
}

export async function rejectAccountMemory(engine: Engine, auth: AuthContext, id: string): Promise<AccountMemory> {
  const scoped = scopeEngine(engine, auth)
  return scoped.db.transaction(async (tx) => {
    await authorizeAccountMemory(tx, auth, true)
    const row = await memoryRow(tx, auth, id)
    if (row.status !== "candidate" && row.status !== "rejected")
      throw new EngineError("conflict", 409, "Only pending memories can be rejected")
    await tx.query("UPDATE account_memory_items SET status='rejected',updated_at=now() WHERE id=$1", [id])
    await tx.query("UPDATE memory_candidates SET status='rejected',updated_at=now() WHERE id=$1", [row.candidate_id])
    if (row.status === "candidate")
      await recordGovernanceEvent(tx, scoped, auth, { action: "memory.review", resourceKind: "memory", resourceId: id })
    return readMemoryView(tx, auth, id)
  })
}

/**
 * Closes the validity period (`PATCH /v2/memories/{id}`). The claim is what recall reads, and the metadata is updated
 * with it so the two stay consistent.
 */
export async function closeAccountMemoryValidity(
  engine: Engine,
  auth: AuthContext,
  id: string,
  validTo: string,
): Promise<AccountMemory> {
  const scoped = scopeEngine(engine, auth)
  return scoped.db.transaction(async (tx) => {
    await authorizeAccountMemory(tx, auth, true)
    const row = await memoryRow(tx, auth, id)
    const view = await readMemoryView(tx, auth, id)
    if (row.status !== "active" || row.superseded_by !== null || row.claim_id === null) {
      throw new EngineError("conflict", 409, "Only a current active memory can be closed", "memory_id")
    }
    if (Date.parse(validTo) <= Date.parse(view.valid_from)) {
      throw new EngineError("validation_error", 422, "valid_to must be after valid_from", "valid_to")
    }
    await tx.query("UPDATE claims SET valid_to = $3 WHERE tenant = $1 AND id = $2", [auth.tenant_id, row.claim_id, validTo])
    await tx.query("UPDATE account_memory_items SET valid_to = $2, updated_at = now() WHERE id = $1", [id, validTo])
    await recordGovernanceEvent(tx, scoped, auth, { action: "memory.update", resourceKind: "memory", resourceId: id })
    return readMemoryView(tx, auth, id)
  })
}

export async function listAccountMemory(
  engine: Engine,
  auth: AuthContext,
  value: ListAccountMemoryRequest = {},
): Promise<AccountMemoryList> {
  const input = ListAccountMemoryRequestSchema.parse(value)
  const limit = input.limit ?? 100
  let cursor: { at: string; id: string } | undefined
  if (input.cursor !== undefined) {
    try {
      const parsed: unknown = JSON.parse(Buffer.from(input.cursor, "base64url").toString("utf8"))
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        !("at" in parsed) ||
        !("id" in parsed) ||
        typeof parsed.at !== "string" ||
        typeof parsed.id !== "string" ||
        parsed.id.length === 0 ||
        parsed.id.length > 256 ||
        !z.iso.datetime({ offset: true }).safeParse(parsed.at.replace(" ", "T").replace(/([+-]\d{2})$/u, "$1:00"))
          .success ||
        Number(parsed.at.slice(0, 4)) < 1
      )
        throw new Error("invalid")
      cursor = { at: parsed.at, id: parsed.id }
    } catch {
      throw new EngineError("validation_error", 422, "Invalid memory cursor", "cursor")
    }
  }
  const scoped = scopeEngine(engine, auth)
  return scoped.db.transaction(async (tx) => {
    await authorizeAccountMemory(tx, auth, false)
    const params: unknown[] = [auth.tenant_id, auth.principal_id]
    const clauses = [
      "m.status <> 'forgotten'",
      liveMemorySourcesPredicate("m", "$2"),
      "(m.status <> 'active' OR (m.superseded_by IS NULL AND m.entry_id IS NOT NULL AND m.fact_id IS NOT NULL AND m.claim_id IS NOT NULL AND EXISTS (SELECT 1 FROM entries e WHERE e.tenant=m.tenant AND e.id=m.entry_id AND e.deleted=FALSE)))",
    ]
    if (input.kind !== undefined) clauses.push(`m.kind=$${params.push(input.kind)}`)
    if (input.status !== undefined) clauses.push(`m.status=$${params.push(input.status)}`)
    if (cursor !== undefined)
      clauses.push(`(m.created_at,m.id)<($${params.push(cursor.at)}::timestamptz,$${params.push(cursor.id)})`)
    const rows = (
      await tx.query<{ readonly id: string; readonly created_at: string }>(
        `SELECT m.id,m.created_at::text FROM account_memory_items m WHERE m.tenant=$1 AND m.principal_id=$2
        AND ${clauses.join(" AND ")} ORDER BY m.created_at DESC,m.id DESC LIMIT $${params.push(limit + 1)}`,
        params,
      )
    ).rows
    const page = rows.slice(0, limit)
    const items: AccountMemory[] = []
    for (const row of page) items.push(await readMemoryView(tx, auth, row.id))
    const last = page.at(-1)
    return {
      groups: ACCOUNT_MEMORY_KINDS.flatMap((kind) => {
        const grouped = items.filter((item) => item.kind === kind)
        return grouped.length === 0 ? [] : [{ kind, items: grouped }]
      }),
      next_cursor:
        rows.length > limit && last !== undefined
          ? Buffer.from(JSON.stringify({ at: last.created_at, id: last.id })).toString("base64url")
          : null,
    }
  })
}

/** Existing MCP proposals opt into the account plane; a verified grant can never activate one. */
export async function proposeExternalAccountMemory(
  engine: Engine,
  auth: AuthContext,
  request: CreateMemoryCandidateRequest,
): Promise<MemoryCandidate & { readonly memory_id: string }> {
  const grant = auth.delegation
  const detail = request.account_memory
  if (grant === undefined || detail === undefined)
    throw new EngineError("forbidden", 403, "Account proposals require a verified external agent grant")
  const input = validateWrite(
    parseAccountMemoryInput({
      kind: detail.kind,
      text: request.content,
      value: detail.value,
      source: {
        kind: "external_agent",
        grant_id: grant.grant_id,
        entry_ids: request.supporting_entry_ids ?? [],
        // A chat-only proposal has no independently verifiable saved quote. The
        // owner confirms content, so only that reviewed text becomes evidence.
        quote: (request.supporting_entry_ids?.length ?? 0) === 0
          ? request.content
          : request.source_reference ?? request.content,
      },
      mode: "inferred",
      confidence: detail.confidence ?? 0.5,
      valid_from: detail.valid_from,
      valid_to: detail.valid_to,
      idempotency_key: `external:${hashParts([request.idempotency_key])}`,
    }),
    true,
  )
  const scoped = scopeEngine(engine, auth)
  return scoped.db.transaction(async (tx) => {
    const actor = sealWriteActor({
      tenantId: auth.tenant_id,
      principalId: auth.principal_id,
      delegation: {
        grantId: grant.grant_id,
        grantVersion: grant.grant_version,
        actions: grant.actions,
        spaceIds: grant.space_ids,
      },
    })
    const policy = await beginWriteAuthority(tx, scoped, actor, "candidate:propose")
    await lockAccountMemory(tx, auth.tenant_id, auth.principal_id)
    const existing = await findIdempotent(tx, auth, input)
    // A signed account-target proposal may come directly from an external chat.
    // Saved evidence retains the existing full Space authority checks when present.
    if ((request.supporting_entry_ids?.length ?? 0) > 0) {
      const scope = await discoverCandidateScope(policy, {
        principal_id: auth.principal_id,
        supporting_entry_ids: request.supporting_entry_ids ?? [],
      })
      await lockCandidateSupports(policy, scope)
    }
    await lockMemorySources(tx, auth, input.source)
    if (existing !== undefined) {
      const candidate = (
        await tx.query<CandidateRow>("SELECT * FROM memory_candidates WHERE tenant=$1 AND id=$2", [
          auth.tenant_id,
          existing.candidate_id,
        ])
      ).rows[0]
      if (candidate === undefined) throw memoryNotFound()
      if (
        candidate.title !== request.title ||
        candidate.content !== request.content ||
        candidate.source_reference !== (request.source_reference ?? null) ||
        JSON.stringify(candidate.supporting_entry_ids) !== JSON.stringify(request.supporting_entry_ids ?? [])
      ) {
        throw new EngineError(
          "conflict",
          409,
          "idempotency_key was used with different candidate input",
          "idempotency_key",
        )
      }
      return { ...candidateView(candidate), memory_id: existing.id }
    }
    const candidateId = newId("mcd")
    const inserted = (
      await tx.query<CandidateRow>(
        `INSERT INTO memory_candidates (id,tenant,principal_id,title,content,source_reference,supporting_entry_ids,idempotency_key)
        VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8)
        ON CONFLICT ON CONSTRAINT memory_candidates_tenant_principal_idempotency_key_key DO NOTHING RETURNING *`,
        [
          candidateId,
          auth.tenant_id,
          auth.principal_id,
          request.title,
          request.content,
          request.source_reference ?? null,
          JSON.stringify(request.supporting_entry_ids ?? []),
          request.idempotency_key,
        ],
      )
    ).rows[0]
    if (inserted === undefined)
      throw new EngineError(
        "conflict",
        409,
        "idempotency_key was already used for another candidate",
        "idempotency_key",
      )
    const memoryId = await insertAccountMemoryCandidate(scoped, tx, auth, input, { candidateId, title: request.title })
    return { ...candidateView(inserted), memory_id: memoryId }
  })
}
