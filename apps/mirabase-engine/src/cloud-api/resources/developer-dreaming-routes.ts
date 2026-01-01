import type { Context, Hono } from "hono"

import { answerMasksSecrets } from "../../memory/capability-switches.js"
import { maskedMemoryJson } from "../evidence-masking.js"
import { DREAM_PROPOSAL_STATUSES } from "../../dreaming/proposals.js"
import { DREAM_STATUSES, isDreamRunId } from "../../dreaming/runs-store.js"
import type { Engine } from "../../engine.js"
import { EngineError } from "../../engine-error.js"
import { recordAccessEvent } from "../../access/access-events.js"
import { forgetAnswerReplays } from "../../requests/idempotency.js"
import { requireCapability, type AuthContext, type AuthServices } from "../../access/auth/index.js"
import { parseCloudResourceId } from "../../requests/cloud-resource-input.js"
import { assertDelegatedSpaces } from "../delegation-bounds.js"
import { developerSpaceId } from "../developer-default-space.js"
import { withSpaceWriteSlot, type DeveloperLimiter } from "../developer-limits.js"
import { authenticateCloudRequest, parseCloudInput, readCloudJson, type CloudHonoEnv } from "../http.js"
import { revertLandedActions } from "../memory-dream-landing.js"
import {
  DREAM_SCOPES, listDreamActions, listDreams, readDream, startDreamCommand, StartDreamRequestSchema, undoDreamCommand,
  UndoDreamRequestSchema,
} from "../memory-dreams.js"
import {
  approveMemoryProposalCommand, ApproveMemoryProposalRequestSchema, listDreamJudgments, listMemoryProposals, readMemoryProposal,
  rejectMemoryProposalCommand, RejectMemoryProposalRequestSchema,
} from "../memory-proposals.js"
import {
  readDeveloperMemorySettings, updateMemorySettingsCommand, UpdateMemorySettingsRequestSchema,
} from "../memory-settings-command.js"
import { assertOnlyQuery, queryError, singleQuery, type RawQuery } from "./developer-page.js"
import { requireVisibleSpace } from "./developer-space-routes.js"

/**
 * `/v2` routes for memory consolidation (dreaming). Registered by `registerDeveloperRoutes` only when
 * `MIRABASE_DEVELOPER_API=on` and `MIRABASE_MEMORY_DREAMING=on`; with either off, none are mounted.
 *
 * - Settings: `GET/PATCH /v2/spaces/{s}/memory/settings`. Reading needs `knowledge:read` and a visible Space; changing
 *   needs `knowledge:manage` and ownership.
 * - Runs: `POST/GET /v2/spaces/{s}/memory/dreams`, `GET /v2/memory/dreams/{id}`, `.../actions`, `POST .../undo`.
 *   Triggering and undoing need `knowledge:write` (the project scope also needs `memory:confirm`, checked in
 *   `memory-dreams.ts`); reading needs `knowledge:read`.
 * - Proposals: `GET /v2/spaces/{s}/memory/proposals`, `GET /v2/memory/proposals/{id}`, `POST .../approve`, `POST
 *   .../reject`. Approve and reject need the same level as undo; checks and visibility are in `memory-proposals.ts`,
 *   landing in `memory-dream-landing.ts`.
 *
 * A delegated grant (MCP) gets 403 on write endpoints: it cannot be rebuilt at execution time, as with export and
 * import. A console session may use every read here and `POST.../undo`, with the same checks as a
 * key of its principal; changing settings, triggering a run, and approving or rejecting a proposal stay key only (not in
 * `SESSION_ROUTES`).
 */

const SETTINGS = "/v2/spaces/:space_id/memory/settings"
const DREAMS = "/v2/spaces/:space_id/memory/dreams"
const DREAM = "/v2/memory/dreams/:dream_id"
const PROPOSALS = "/v2/spaces/:space_id/memory/proposals"
const PROPOSAL = "/v2/memory/proposals/:proposal_id"

/**
 * A delegated MCP identity cannot change dreaming settings, trigger a run or undo one; only `delegation` is checked. Do
 * not use `assertNotDelegated`: it also treats a key narrowed to a Space as delegated, and such a key may do these on
 * its own Space.
 */
function refuseDelegation(auth: AuthContext, what: string): void {
  if (auth.delegation !== undefined) throw new EngineError("forbidden", 403, `a delegated grant cannot ${what}`)
}

/** First check without a lock: visible but not owned is 403. `lockOwnedSpace` checks again inside the transaction. */
async function requireOwnedSpace(engine: Engine, auth: AuthContext, spaceId: string): Promise<void> {
  assertDelegatedSpaces(auth, [spaceId])
  const space = await requireVisibleSpace(engine, auth, spaceId)
  if (space.access_role !== "owner") {
    throw new EngineError("forbidden", 403, "only the Space owner changes its memory settings", "space_id")
  }
}

function dreamIdOf(context: Context<CloudHonoEnv>): string {
  return parseCloudResourceId(context.req.param("dream_id") ?? "", "dream_id")
}

function proposalIdOf(context: Context<CloudHonoEnv>): string {
  return parseCloudResourceId(context.req.param("proposal_id") ?? "", "proposal_id")
}

/** List `limit` (1–100, default 20, as for other `/v2` lists) and `cursor`. */
function pageOf(raw: RawQuery): { readonly limit: number; readonly cursor?: string } {
  const rawLimit = singleQuery(raw, "limit")
  const limit = rawLimit === undefined ? 20 : Number(rawLimit)
  if (rawLimit !== undefined && (!/^\d{1,3}$/u.test(rawLimit) || limit < 1 || limit > 100)) {
    throw queryError("limit must be an integer between 1 and 100", "limit")
  }
  const cursor = singleQuery(raw, "cursor")
  return { limit, ...(cursor === undefined ? {} : { cursor }) }
}

function enumQuery<T extends string>(raw: RawQuery, key: string, values: readonly T[]): T | undefined {
  const value = singleQuery(raw, key)
  if (value === undefined) return undefined
  const known = values.find((candidate) => candidate === value)
  if (known === undefined) throw queryError(`${key} must be one of ${values.join(", ")}`, key)
  return known
}

function registerDreamingReads(app: Hono<CloudHonoEnv>, engine: Engine, authServices: AuthServices): void {
  app.get(SETTINGS, async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    requireCapability(auth, "knowledge:read")
    const spaceId = developerSpaceId(context)
    assertDelegatedSpaces(auth, [spaceId])
    await requireVisibleSpace(engine, auth, spaceId)
    return context.json(await readDeveloperMemorySettings(engine, { tenantId: auth.tenant_id, spaceId }, auth))
  })

  app.get(DREAMS, async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    requireCapability(auth, "knowledge:read")
    const spaceId = developerSpaceId(context)
    const raw = context.req.queries()
    assertOnlyQuery(raw, ["limit", "cursor", "scope", "status"])
    const query = { ...pageOf(raw), scope: enumQuery(raw, "scope", DREAM_SCOPES), status: enumQuery(raw, "status", DREAM_STATUSES) }
    assertDelegatedSpaces(auth, [spaceId])
    await requireVisibleSpace(engine, auth, spaceId)
    return context.json(await listDreams(engine.db, auth, spaceId, query))
  })

  app.get(DREAM, async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    requireCapability(auth, "knowledge:read")
    const dream = await readDream(engine.db, auth, dreamIdOf(context))
    await recordAccessEvent(engine.db, auth, { action: "memory.dream.read", resourceKind: "dream", resourceId: dream.id, spaceId: dream.space_id })
    return context.json(dream)
  })

  app.get(`${DREAM}/actions`, async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    requireCapability(auth, "knowledge:read")
    const dreamId = dreamIdOf(context)
    const raw = context.req.queries()
    assertOnlyQuery(raw, ["limit", "cursor"])
    const page = await listDreamActions(engine.db, auth, dreamId, pageOf(raw))
    await recordAccessEvent(engine.db, auth, { action: "memory.dream.read", resourceKind: "dream", resourceId: dreamId })
    return context.json(maskedMemoryJson(page, answerMasksSecrets(engine.env)))
  })

  app.get(`${DREAM}/judgments`, async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    requireCapability(auth, "knowledge:read")
    const dreamId = dreamIdOf(context)
    const raw = context.req.queries()
    assertOnlyQuery(raw, ["limit", "cursor"])
    const query = pageOf(raw)
    const dream = await readDream(engine.db, auth, dreamId)
    const page = await listDreamJudgments(engine.db, auth, dreamId, query)
    await recordAccessEvent(engine.db, auth, { action: "memory.dream.read", resourceKind: "dream", resourceId: dreamId, spaceId: dream.space_id })
    return context.json(maskedMemoryJson(page, answerMasksSecrets(engine.env)))
  })

  app.get(PROPOSALS, async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    requireCapability(auth, "knowledge:read")
    const spaceId = developerSpaceId(context)
    const raw = context.req.queries()
    assertOnlyQuery(raw, ["limit", "cursor", "status", "dream_id"])
    const dreamId = singleQuery(raw, "dream_id")
    if (dreamId !== undefined && !isDreamRunId(dreamId)) throw queryError("dream_id is a dream id", "dream_id")
    const query = { ...pageOf(raw), status: enumQuery(raw, "status", DREAM_PROPOSAL_STATUSES) ?? "open", dreamId }
    assertDelegatedSpaces(auth, [spaceId])
    await requireVisibleSpace(engine, auth, spaceId)
    const page = await listMemoryProposals(engine.db, auth, spaceId, query)
    // Proposals contain statements and verbatim quotes, so listing also records a read event.
    await recordAccessEvent(engine.db, auth, { action: "memory.proposal.read", resourceKind: "proposal", spaceId })
    return context.json(maskedMemoryJson(page, answerMasksSecrets(engine.env)))
  })

  app.get(PROPOSAL, async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    requireCapability(auth, "knowledge:read")
    const proposal = await readMemoryProposal(engine.db, auth, proposalIdOf(context))
    await recordAccessEvent(engine.db, auth, {
      action: "memory.proposal.read", resourceKind: "proposal", resourceId: proposal.id, spaceId: proposal.space_id,
    })
    return context.json(maskedMemoryJson(proposal, answerMasksSecrets(engine.env)))
  })
}

function registerDreamingWrites(app: Hono<CloudHonoEnv>, engine: Engine, authServices: AuthServices, limiter: DeveloperLimiter): void {
  app.patch(SETTINGS, async (context) => {
    const raw = await readCloudJson(context)
    const auth = await authenticateCloudRequest(context, authServices, raw)
    requireCapability(auth, "knowledge:manage")
    refuseDelegation(auth, "change memory settings")
    const spaceId = developerSpaceId(context)
    const input = parseCloudInput(UpdateMemorySettingsRequestSchema, raw)
    await requireOwnedSpace(engine, auth, spaceId)
    const body = await withSpaceWriteSlot(limiter, auth, spaceId, () => updateMemorySettingsCommand(engine, auth, {
      spaceId, input, idempotencyKey: context.req.header("idempotency-key"),
    }))
    return context.json(maskedMemoryJson(body, answerMasksSecrets(engine.env)))
  })

  app.post(DREAMS, async (context) => {
    // `scope` is optional: no body and `{}` mean the same, as for undo, approve and reject.
    const raw = await readCloudJson(context, { allowEmpty: true })
    const auth = await authenticateCloudRequest(context, authServices, raw)
    requireCapability(auth, "knowledge:write")
    refuseDelegation(auth, "start a dream")
    const spaceId = developerSpaceId(context)
    const { scope } = parseCloudInput(StartDreamRequestSchema, raw)
    const receipt = await withSpaceWriteSlot(limiter, auth, spaceId, () => startDreamCommand(engine, auth, {
      spaceId, scope, idempotencyKey: context.req.header("idempotency-key"),
    }))
    return context.json(receipt, 202, { location: `/v2/jobs/${receipt.job_id}` })
  })

  app.post(`${DREAM}/undo`, async (context) => {
    const raw = await readCloudJson(context, { allowEmpty: true })
    const auth = await authenticateCloudRequest(context, authServices, raw)
    requireCapability(auth, "knowledge:write")
    refuseDelegation(auth, "undo a dream")
    parseCloudInput(UndoDreamRequestSchema, raw)
    const receipt = await undoDreamCommand(engine, auth, {
      dreamId: dreamIdOf(context), idempotencyKey: context.req.header("idempotency-key"), limiter, revertLanded: revertLandedActions,
    })
    // Undo restores memories that consolidation changed, and answer replays may hold consolidated content: invalidate
    // them.
    await forgetAnswerReplays(engine.db, auth.tenant_id)
    return context.json(receipt)
  })

  app.post(`${PROPOSAL}/approve`, async (context) => {
    const raw = await readCloudJson(context, { allowEmpty: true })
    const auth = await authenticateCloudRequest(context, authServices, raw)
    requireCapability(auth, "knowledge:write")
    refuseDelegation(auth, "approve a memory proposal")
    parseCloudInput(ApproveMemoryProposalRequestSchema, raw)
    const proposal = await approveMemoryProposalCommand(engine, auth, {
      proposalId: proposalIdOf(context), idempotencyKey: context.req.header("idempotency-key"), limiter,
    })
    // Approve is the step that lands consolidation and changes memories (reject and dreaming itself do not): invalidate
    // answer replays.
    await forgetAnswerReplays(engine.db, auth.tenant_id)
    return context.json(maskedMemoryJson(proposal, answerMasksSecrets(engine.env)))
  })

  app.post(`${PROPOSAL}/reject`, async (context) => {
    const raw = await readCloudJson(context, { allowEmpty: true })
    const auth = await authenticateCloudRequest(context, authServices, raw)
    requireCapability(auth, "knowledge:write")
    refuseDelegation(auth, "reject a memory proposal")
    parseCloudInput(RejectMemoryProposalRequestSchema, raw)
    return context.json(maskedMemoryJson(await rejectMemoryProposalCommand(engine, auth, {
      proposalId: proposalIdOf(context), idempotencyKey: context.req.header("idempotency-key"), limiter,
    }), answerMasksSecrets(engine.env)))
  })
}

export function registerDeveloperDreamingRoutes(
  app: Hono<CloudHonoEnv>,
  engine: Engine,
  authServices: AuthServices,
  lanes: { readonly servesReads: boolean; readonly servesWrites: boolean },
  limiter: DeveloperLimiter,
): void {
  if (lanes.servesReads) registerDreamingReads(app, engine, authServices)
  if (lanes.servesWrites) registerDreamingWrites(app, engine, authServices, limiter)
}
