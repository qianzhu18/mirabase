import type { Context, Hono } from "hono"
import { z } from "zod"

import type { DeveloperApiLimits } from "../../developer-api/config.js"
import type { Engine } from "../../engine.js"
import { EngineError } from "../../engine-error.js"
import { recordAccessEvent } from "../../access/access-events.js"
import { requireCapability, type AuthServices } from "../../access/auth/index.js"
import { parseCloudResourceId } from "../../requests/cloud-resource-input.js"
import { developerSpaceId } from "../developer-default-space.js"
import type { DeveloperLimiter } from "../developer-limits.js"
import { authenticateCloudRequest, parseCloudInput, readCloudJson, type CloudHonoEnv } from "../http.js"
import {
  DEV_PROPOSAL_STATUSES, decideProposal, listVisibleProposals, proposalDiff, readVisibleProposal,
  type DevProposalStatus, type ProposalDecision,
} from "../proposals.js"
import { assertOnlyQuery, parseDeveloperPage, queryError, singleQuery, type RawQuery } from "./developer-page.js"
import { requireVisibleSpace } from "./developer-space-routes.js"

/**
 * Proposal endpoints. Reads are visible to the author and reviewers; everyone else gets the same 404 as for a missing
 * proposal. Approve and reject require a reviewer; withdraw requires the author. A by-id write first reads the proposal
 * without a lock to find the Space, and takes that Space's write slot only after visibility passes.
 */
const MESSAGE_MAX_CODE_POINTS = 120

const ApproveRequestSchema = z.object({
  message: z.string().refine((value) => [...value].length <= MESSAGE_MAX_CODE_POINTS, "message is too long").optional(),
}).strict()

const EmptyRequestSchema = z.object({}).strict()

function proposalIdOf(context: Context<CloudHonoEnv>): string {
  return parseCloudResourceId(context.req.param("proposal_id") ?? "", "proposal_id")
}

function isStatus(value: string): value is DevProposalStatus {
  return (DEV_PROPOSAL_STATUSES as readonly string[]).includes(value)
}

/**
 * The parameter is `author_id`: `principal_id` in a query string is an identity override. Same length rule as resource
 * ids.
 */
function optionalId(raw: RawQuery, key: "entry_id" | "author_id"): string | undefined {
  const value = singleQuery(raw, key)
  if (value === undefined) return undefined
  if (value.length === 0 || value.length > 256) throw queryError(`${key} must be between 1 and 256 characters`, key)
  return value
}

function parseListQuery(raw: RawQuery): {
  readonly status: DevProposalStatus
  readonly entryId?: string
  readonly authorId?: string
  readonly limit: number
  readonly cursor?: string
} {
  assertOnlyQuery(raw, ["status", "entry_id", "author_id", "limit", "cursor"])
  const status = singleQuery(raw, "status") ?? "open"
  if (!isStatus(status)) throw queryError(`status must be one of ${DEV_PROPOSAL_STATUSES.join(", ")}`, "status")
  const { status: _status, entry_id: _entry, author_id: _author, ...page } = raw
  const entryId = optionalId(raw, "entry_id")
  const authorId = optionalId(raw, "author_id")
  return {
    status, ...parseDeveloperPage(page),
    ...(entryId === undefined ? {} : { entryId }),
    ...(authorId === undefined ? {} : { authorId }),
  }
}

function notFound(): EngineError {
  return new EngineError("not_found", 404, "Proposal not found", "proposal_id")
}

function registerProposalReads(app: Hono<CloudHonoEnv>, engine: Engine, authServices: AuthServices): void {
  app.get("/v2/spaces/:space_id/proposals", async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    requireCapability(auth, "knowledge:read")
    const spaceId = developerSpaceId(context)
    const query = parseListQuery(context.req.queries())
    await requireVisibleSpace(engine, auth, spaceId)
    return context.json(await listVisibleProposals(engine.db, auth, { spaceId, ...query }))
  })

  app.get("/v2/proposals/:proposal_id", async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    requireCapability(auth, "knowledge:read")
    const proposal = await readVisibleProposal(engine.db, auth, proposalIdOf(context))
    if (proposal === undefined) throw notFound()
    await recordAccessEvent(engine.db, auth, {
      action: "proposal.read", resourceKind: "proposal", resourceId: proposal.id, versionId: proposal.proposed_version_id, spaceId: proposal.space_id,
    })
    return context.json(proposal)
  })

  app.get("/v2/proposals/:proposal_id/diff", async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    requireCapability(auth, "knowledge:read")
    const raw = context.req.queries()
    assertOnlyQuery(raw, ["against"])
    const against = singleQuery(raw, "against") ?? "base"
    if (against !== "base" && against !== "latest") throw queryError("against must be base or latest", "against")
    return context.json(await proposalDiff(engine, auth, { proposalId: proposalIdOf(context), against }))
  })
}

function registerProposalWrites(
  app: Hono<CloudHonoEnv>,
  engine: Engine,
  authServices: AuthServices,
  commands: { readonly limiter: DeveloperLimiter; readonly limits: DeveloperApiLimits },
): void {
  for (const decision of ["approve", "reject", "withdraw"] as const satisfies readonly ProposalDecision[]) {
    app.post(`/v2/proposals/:proposal_id/${decision}`, async (context) => {
      const raw = await readCloudJson(context, { content: true, allowEmpty: true })
      const auth = await authenticateCloudRequest(context, authServices, raw)
      requireCapability(auth, "knowledge:write")
      let message: string | undefined
      if (decision === "approve") message = parseCloudInput(ApproveRequestSchema, raw).message
      else parseCloudInput(EmptyRequestSchema, raw)
      return context.json(await decideProposal(engine, auth, commands, {
        proposalId: proposalIdOf(context), decision, message, idempotencyKey: context.req.header("idempotency-key"),
      }))
    })
  }
}

export function registerDeveloperProposalRoutes(
  app: Hono<CloudHonoEnv>,
  engine: Engine,
  authServices: AuthServices,
  lanes: { readonly servesReads: boolean; readonly servesWrites: boolean },
  commands: { readonly limiter: DeveloperLimiter; readonly limits: DeveloperApiLimits },
): void {
  if (lanes.servesReads) registerProposalReads(app, engine, authServices)
  if (lanes.servesWrites) registerProposalWrites(app, engine, authServices, commands)
}
