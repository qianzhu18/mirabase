import type { Context, Hono } from "hono"
import { z } from "zod"

import { tenantRequestsPerMinute, tenantRetrievalConcurrency, type DeveloperApiLimits } from "../../developer-api/config.js"
import type { Engine } from "../../engine.js"
import { EngineError } from "../../engine-error.js"
import { resolveSpaceRef } from "../developer-default-space.js"
import { readTenantQueueState } from "../../jobs/queue-estimate.js"
import {
  issueApiKeyCommand,
  listApiKeys,
  readApiKey,
  readOwnApiKey,
  revokeApiKey,
  rotateApiKey,
  TENANT_ADMIN_ROLE,
} from "../api-key-service.js"
import { CapabilitySchema, requireCapability, type AuthContext, type AuthServices } from "../../access/auth/index.js"
import { unauthorized } from "../../access/auth/errors.js"
import { cloudInputString } from "../../requests/cloud-input-string.js"
import { metadataScopeGroups, MetadataScopeSchema } from "../../entries/entry-metadata.js"
import { parseCloudResourceId } from "../../requests/cloud-resource-input.js"
import { unknownQueryParameter } from "../../requests/unknown-query.js"
import { authenticateCloudRequest, parseCloudInput, readCloudJson, type CloudHonoEnv } from "../http.js"
import {
  createPrincipal,
  listPrincipals,
  readOwnPrincipal,
  readPrincipal,
  updatePrincipal,
} from "../principal-service.js"
import { authContentNarrowed, spaceAccessMode } from "../../access/space-access.js"
import { scopeEngine } from "../../access/tenant-scope.js"
import { readSpaceUsage, readTenantUsage } from "../usage-counters.js"
import {
  decodeUsageHistoryCursor,
  pageUsageHistory,
  readUsageHistory,
  USAGE_HISTORY_GROUPS,
  USAGE_HISTORY_MAX_DAYS,
  usageHistoryCsv,
  type UsageHistory,
  type UsageHistoryGroup,
} from "../usage-history.js"
import { isPrepaidPlan, modelQuotas, planLimits, readTenantPlan } from "../../developer-api/plans.js"
import { recordProductEvent, requireHostedPorts } from "../../hosted-seam/ports.js"
import { assertOnlyQuery, parseDeveloperPage, queryError, singleQuery, type RawQuery } from "./developer-page.js"

/**
 * Request fields are `actor_id` and `grant_capabilities`, not `principal_id` and `capabilities`:
 * `assertNoAuthContextOverrides` treats those keys anywhere in a request body as an identity override and returns 403.
 * Do not change: this is a security boundary. Responses keep the original names, as with `actor_id` in `GET
 * /v2/audit/events`.
 */
const GrantCapabilitiesSchema = z.array(CapabilitySchema)

const CreatePrincipalRequestSchema = z.object({
  kind: z.enum(["human", "agent"]),
  grant_capabilities: GrantCapabilitiesSchema.optional(),
}).strict()

const UpdatePrincipalRequestSchema = z.object({
  grant_capabilities: GrantCapabilitiesSchema,
}).strict()

const SpaceIdSchema = cloudInputString(256, "trim", "nonempty")

const CreateApiKeyRequestSchema = z.object({
  actor_id: cloudInputString(256, "trim", "nonempty"),
  name: cloudInputString(256, "trim", "nonempty"),
  grant_capabilities: GrantCapabilitiesSchema.min(1),
  allowed_space_ids: z.array(SpaceIdSchema).min(1).max(100).optional(),
  // Metadata scope (migration 0115): the key can read only entries with these labels; see `key-metadata-scope.ts`.
  metadata_scope: MetadataScopeSchema.optional(),
  // Only the shape is validated; the value goes to PostgreSQL unchanged, without passing through JS Date. Year 0 has a
  // valid shape but PostgreSQL rejects it.
  expires_at: z.iso.datetime({ offset: true }).refine((value) => !value.startsWith("0000")).optional(),
}).strict()

function idempotencyKeyOf(context: Context<CloudHonoEnv>): string | undefined {
  return context.req.header("idempotency-key")
}

function registerPrincipalRoutes(
  app: Hono<CloudHonoEnv>,
  engine: Engine,
  authServices: AuthServices,
  lanes: { readonly servesReads: boolean; readonly servesWrites: boolean },
  limits: DeveloperApiLimits,
): void {
  if (lanes.servesReads) {
    app.get("/v2/principals", async (context) => {
      const auth = await authenticateCloudRequest(context, authServices)
      return context.json(await listPrincipals(engine, auth, parseDeveloperPage(context.req.queries())))
    })

    app.get("/v2/principals/:principal_id", async (context) => {
      const auth = await authenticateCloudRequest(context, authServices)
      const principalId = parseCloudResourceId(context.req.param("principal_id"), "principal_id")
      return context.json(await readPrincipal(engine, auth, principalId))
    })
  }
  if (lanes.servesWrites) {
    app.post("/v2/principals", async (context) => {
      const raw = await readCloudJson(context)
      const auth = await authenticateCloudRequest(context, authServices, raw)
      const input = parseCloudInput(CreatePrincipalRequestSchema, raw)
      const view = await createPrincipal(engine, auth, {
        kind: input.kind,
        ...(input.grant_capabilities === undefined ? {} : { capabilities: input.grant_capabilities }),
      }, idempotencyKeyOf(context), limits)
      return context.json(view, 201)
    })

    app.patch("/v2/principals/:principal_id", async (context) => {
      const raw = await readCloudJson(context)
      const auth = await authenticateCloudRequest(context, authServices, raw)
      const input = parseCloudInput(UpdatePrincipalRequestSchema, raw)
      const principalId = parseCloudResourceId(context.req.param("principal_id"), "principal_id")
      const view = await updatePrincipal(engine, auth, principalId, { capabilities: input.grant_capabilities },
        idempotencyKeyOf(context))
      return context.json(view)
    })
  }
}

/**
 * Prepaid tokens (`MIRABASE_DEVELOPER_BILLING=on`, prepaid accounts only): each key also shows its token limit and its
 * usage this month and in total. Off, or another plan: the keys as they are, no
 * statement more.
 */
async function withKeyTokenFigures<T extends { readonly id: string }>(
  engine: Engine,
  limits: DeveloperApiLimits,
  auth: AuthContext,
  keys: readonly T[],
): Promise<readonly T[]> {
  if (limits.prepaidBilling !== true || keys.length === 0) return keys
  if (!isPrepaidPlan(limits, await readTenantPlan(engine.db, auth.tenant_id))) return keys
  const figures = await requireHostedPorts("prepaid tokens (MIRABASE_DEVELOPER_BILLING)").billing.readKeyTokenFigures(scopeEngine(engine, auth).db, auth.tenant_id, keys.map((key) => key.id))
  return keys.map((key) => ({ ...key, ...figures.get(key.id) }))
}

/**
 * `allowed_space_ids` takes the Space references every other route takes (`default`, `ext:<external_id>`), resolved for
 * the caller exactly as in a path (`resolveSpaceRef`). Before 2026-11-22 the list was compared as given, so `default`
 * answered 404. A reference that resolves to nothing answers 404 on its own index, as an unknown id does.
 */
async function resolveAllowedSpaceRefs(
  engine: Engine,
  auth: AuthContext,
  refs: readonly string[] | undefined,
): Promise<readonly string[] | undefined> {
  if (refs === undefined) return undefined
  const resolved: string[] = []
  for (const [index, ref] of refs.entries()) {
    try {
      resolved.push(await resolveSpaceRef(engine, auth, ref))
    } catch (error) {
      if (error instanceof EngineError && error.status === 404) {
        throw new EngineError(error.code, 404, error.message, `allowed_space_ids[${String(index)}]`)
      }
      throw error
    }
  }
  return resolved
}

function registerApiKeyRoutes(
  app: Hono<CloudHonoEnv>,
  engine: Engine,
  authServices: AuthServices,
  lanes: { readonly servesReads: boolean; readonly servesWrites: boolean },
  limits: DeveloperApiLimits,
): void {
  if (lanes.servesReads) {
    app.get("/v2/api-keys", async (context) => {
      const auth = await authenticateCloudRequest(context, authServices)
      const page = await listApiKeys(engine, auth, parseDeveloperPage(context.req.queries()))
      return context.json({ ...page, data: await withKeyTokenFigures(engine, limits, auth, page.data) })
    })

    app.get("/v2/api-keys/:key_id", async (context) => {
      const auth = await authenticateCloudRequest(context, authServices)
      const key = await readApiKey(engine, auth, parseCloudResourceId(context.req.param("key_id"), "key_id"))
      const [withFigures] = await withKeyTokenFigures(engine, limits, auth, [key])
      return context.json(withFigures ?? key)
    })
  }
  if (lanes.servesWrites) {
    app.post("/v2/api-keys", async (context) => {
      const raw = await readCloudJson(context)
      const auth = await authenticateCloudRequest(context, authServices, raw)
      const input = parseCloudInput(CreateApiKeyRequestSchema, raw)
      const allowedSpaceIds = await resolveAllowedSpaceRefs(engine, auth, input.allowed_space_ids)
      const receipt = await issueApiKeyCommand(engine, auth, {
        principalId: input.actor_id,
        name: input.name,
        capabilities: input.grant_capabilities,
        ...(allowedSpaceIds === undefined ? {} : { allowedSpaceIds }),
        ...(input.metadata_scope === undefined ? {} : { metadataScope: metadataScopeGroups(input.metadata_scope) }),
        ...(input.expires_at === undefined ? {} : { expiresAt: input.expires_at }),
      }, idempotencyKeyOf(context), limits)
      await recordProductEvent(engine.db, {
        tenant: auth.tenant_id, event: "first_key_created", dedupeKey: "first_key_created",
        properties: { via: context.get("consoleSession") === undefined ? "api" : "console" },
      })
      return context.json(receipt, 201)
    })

    app.delete("/v2/api-keys/:key_id", async (context) => {
      const auth = await authenticateCloudRequest(context, authServices)
      const keyId = parseCloudResourceId(context.req.param("key_id"), "key_id")
      await revokeApiKey(engine, auth, keyId)
      // A key revoking itself is read back outside the management path: a narrowed key cannot use `readApiKey`, and the
      // revocation is already committed.
      const own = keyId === auth.api_key?.key_id ? await readOwnApiKey(engine, auth, keyId) : undefined
      return context.json(own ?? await readApiKey(engine, auth, keyId))
    })

    app.post("/v2/api-keys/:key_id/rotate", async (context) => {
      const auth = await authenticateCloudRequest(context, authServices)
      const keyId = parseCloudResourceId(context.req.param("key_id"), "key_id")
      return context.json(await rotateApiKey(engine, auth, keyId, idempotencyKeyOf(context), limits))
    })
  }
}

/** The names are the stable interface; internal field names are not. */
function limitFigures(limits: DeveloperApiLimits, model: ReturnType<typeof modelQuotas>) {
  const figures: Readonly<Record<string, number | undefined>> = {
    requests_per_minute_read: limits.readRequestsPerMinute,
    requests_per_minute_write: limits.writeRequestsPerMinute,
    retrieval_concurrency: limits.retrievalConcurrency,
    agent_retrieval_concurrency: limits.agentRetrievalConcurrency,
    answer_concurrency: limits.answerConcurrency,
    space_write_concurrency: limits.spaceWriteConcurrency,
    space_writes_per_month: limits.spaceWritesPerMonth,
    tenant_writes_per_month: limits.tenantWritesPerMonth,
    space_storage_bytes: limits.spaceStorageBytes,
    tenant_storage_bytes: limits.tenantStorageBytes,
    tenant_queued_jobs: limits.tenantQueuedJobs,
    space_active_branches: limits.spaceActiveBranches,
    branch_paths: limits.branchPaths,
    branch_checkpoints: limits.branchCheckpoints,
    branch_ttl_days: limits.branchTtlDays,
    branch_reclaim_days: limits.branchReclaimDays,
    space_snapshots: limits.spaceSnapshots,
    snapshot_files: limits.snapshotFiles,
    export_max_bytes: limits.exportMaxBytes,
    import_max_bytes: limits.importMaxBytes,
    tenant_api_keys: limits.tenantApiKeys,
    tenant_principals: limits.tenantPrincipals,
    tenant_spaces: limits.tenantSpaces,
    team_members: limits.teamMembers,
    team_pending_invitations: limits.teamPendingInvitations,
    team_invitations_per_day: limits.teamInvitationsPerDay,
    tenant_requests_per_minute_read: tenantRequestsPerMinute(limits, "read"),
    tenant_requests_per_minute_write: tenantRequestsPerMinute(limits, "write"),
    tenant_retrieval_concurrency: tenantRetrievalConcurrency(limits),
    // Present only on plans with a model usage limit (the free plan).
    ...(model === undefined ? {} : {
      tenant_model_tokens_per_month: model.tokens,
      tenant_model_spend_micro_usd_per_month: model.spendMicroUsd,
    }),
  }
  // A stored quota this deployment does not limit (`0` on a self-hosted one) is left out, like the model quotas above.
  return Object.entries(figures).flatMap(([name, value]) => value === undefined ? [] : [{ name, value }])
}

const USAGE_HISTORY_DEFAULT_LIMIT = 20
const USAGE_HISTORY_MAX_LIMIT = 100

function usageHistoryGroup(raw: RawQuery): UsageHistoryGroup {
  const value = singleQuery(raw, "group_by") ?? "day"
  const group = USAGE_HISTORY_GROUPS.find((candidate) => candidate === value)
  if (group === undefined) throw queryError(`group_by must be one of ${USAGE_HISTORY_GROUPS.join(", ")}`, "group_by")
  return group
}

function boundedInteger(raw: RawQuery, key: string, fallback: number, max: number): number {
  const value = singleQuery(raw, key)
  if (value === undefined) return fallback
  const parsed = /^\d{1,3}$/u.test(value) ? Number(value) : 0
  if (parsed < 1 || parsed > max) throw queryError(`${key} must be an integer between 1 and ${max}`, key)
  return parsed
}

/**
 * Who sees how much usage history:
 * - Whole account: a team Owner or Admin (session), or an un-narrowed `tenant_admin` key. Same rule as `tenant_totals`
 *   of `GET /v2/usage`; narrowing is `authContentNarrowed` (Space narrowing, delegation, metadata scope).
 * - Any other key: only its own rows. It sees neither the ids nor the usage of other keys.
 * - No key and not a manager (member session, delegation, OIDC): 403.
 * A key with a metadata scope never reaches here: these routes are not in `METADATA_SCOPE_ROUTES` and return 403
 * `scoped_key_route_unavailable`, like `GET /v2/usage`.
 */
function usageHistoryKeyFilter(auth: AuthContext): string | undefined {
  if (auth.roles.includes(TENANT_ADMIN_ROLE) && !authContentNarrowed(auth)) return undefined
  if (auth.api_key === undefined) {
    throw new EngineError("forbidden", 403, "Usage history for the whole account is visible to a team owner or admin, or an unrestricted admin key")
  }
  return auth.api_key.key_id
}

async function loadUsageHistory(engine: Engine, auth: AuthContext, raw: RawQuery): Promise<UsageHistory> {
  requireCapability(auth, "knowledge:read")
  const apiKeyId = usageHistoryKeyFilter(auth)
  return readUsageHistory(scopeEngine(engine, auth).db, auth.tenant_id, {
    groupBy: usageHistoryGroup(raw),
    days: boundedInteger(raw, "days", USAGE_HISTORY_MAX_DAYS, USAGE_HISTORY_MAX_DAYS),
    ...(apiKeyId === undefined ? {} : { apiKeyId }),
  })
}

function registerAccountReadRoutes(
  app: Hono<CloudHonoEnv>,
  engine: Engine,
  authServices: AuthServices,
  limits: DeveloperApiLimits,
): void {
  // Requires no capability: a key stripped of all capabilities needs this route to see what it has left.
  app.get("/v2/whoami", async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    const principal = await readOwnPrincipal(engine, auth)
    if (principal === undefined) throw unauthorized()
    const key = auth.api_key === undefined ? undefined : await readOwnApiKey(engine, auth, auth.api_key.key_id)
    return context.json({
      tenant_id: auth.tenant_id,
      principal,
      ...(key === undefined ? {} : {
        key: {
          id: key.id,
          prefix: key.prefix,
          capabilities: key.capabilities,
          ...(key.allowed_space_ids === undefined ? {} : { allowed_space_ids: key.allowed_space_ids }),
          ...(key.metadata_scope === undefined ? {} : { metadata_scope: key.metadata_scope }),
          ...(key.expires_at === undefined ? {} : { expires_at: key.expires_at }),
        },
      }),
      effective_capabilities: auth.capabilities,
    })
  })

  app.get("/v2/usage", async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    requireCapability(auth, "knowledge:read")
    const query = parseDeveloperPage(context.req.queries())
    const scoped = scopeEngine(engine, auth)
    const plan = await readTenantPlan(engine.db, auth.tenant_id)
    const page = await readSpaceUsage(scoped.db, planLimits(limits, plan), {
      tenantId: auth.tenant_id, principalId: auth.principal_id, mode: spaceAccessMode(auth), ...query,
    })
    // Tenant totals include Spaces the caller may not see, so they go only to an un-narrowed admin, and only on the
    // first page.
    const tenantWide = query.cursor === undefined
      && auth.roles.includes(TENANT_ADMIN_ROLE)
      && auth.api_key?.allowed_space_ids === undefined
      && auth.api_key?.metadata_scope === undefined
    // Kept out of `data`: the first page must not exceed the caller's `limit`.
    return context.json({
      ...page,
      plan,
      ...(tenantWide ? { tenant_totals: await readTenantUsage(scoped.db, limits, auth.tenant_id) } : {}),
    })
  })

  // Usage history: the last 30 days by day, key and operation, from the same ledgers operators see
  // (`usage-history.ts`), without amounts.
  app.get("/v2/usage/history", async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    const raw = context.req.queries()
    assertOnlyQuery(raw, ["group_by", "days", "cursor", "limit"])
    const limit = boundedInteger(raw, "limit", USAGE_HISTORY_DEFAULT_LIMIT, USAGE_HISTORY_MAX_LIMIT)
    const cursor = singleQuery(raw, "cursor")
    const after = cursor === undefined ? undefined : decodeUsageHistoryCursor(cursor, usageHistoryGroup(raw))
    const history = await loadUsageHistory(engine, auth, raw)
    return context.json({
      ...pageUsageHistory(history, { limit, ...(after === undefined ? {} : { after }) }),
      group_by: history.group_by,
      from: history.from,
      to: history.to,
    })
  })

  // The same data as CSV in one response (row count is bounded; see `usage-history.ts`).
  app.get("/v2/usage/history/export", async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    const raw = context.req.queries()
    assertOnlyQuery(raw, ["group_by", "days"])
    const history = await loadUsageHistory(engine, auth, raw)
    context.header("Content-Type", "text/csv; charset=utf-8")
    context.header("Content-Disposition", `attachment; filename="mirabase-usage-by-${history.group_by}-${history.from}.csv"`)
    context.header("Cache-Control", "no-store")
    return context.body(usageHistoryCsv(history))
  })

  // This account's processing queue (`jobs/queue-estimate.ts`): queued and running job counts, whether an operator
  // paused it, an estimate of the remaining time, and the limits. It counts the whole account, so it has the same gate
  // as `tenant_totals`: an un-narrowed admin.
  app.get("/v2/queue", async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    requireCapability(auth, "knowledge:read")
    const keys = Object.keys(context.req.queries())
    if (keys[0] !== undefined) throw unknownQueryParameter(keys[0], [])
    const tenantWide = auth.roles.includes(TENANT_ADMIN_ROLE)
      && auth.api_key?.allowed_space_ids === undefined
      && auth.api_key?.metadata_scope === undefined
    if (!tenantWide) {
      throw new EngineError("forbidden", 403, "the account's queue is visible to an unrestricted admin key; use GET /v2/entries/{id}/processing for one file")
    }
    const plan = await readTenantPlan(engine.db, auth.tenant_id)
    const state = await readTenantQueueState(engine.db, auth.tenant_id)
    return context.json({ ...state, limit: planLimits(limits, plan).tenantQueuedJobs, as_of: new Date().toISOString() })
  })

  // The limits in effect for this account: the deployment configuration tightened by the account's plan. The plan is
  // not secret; any authenticated caller can read it.
  app.get("/v2/limits", async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    const plan = await readTenantPlan(engine.db, auth.tenant_id)
    return context.json({ data: limitFigures(planLimits(limits, plan), modelQuotas(limits, plan)), plan })
  })
}

export function registerDeveloperIdentityRoutes(
  app: Hono<CloudHonoEnv>,
  engine: Engine,
  authServices: AuthServices,
  lanes: { readonly servesReads: boolean; readonly servesWrites: boolean },
  limits: DeveloperApiLimits,
): void {
  if (lanes.servesReads) registerAccountReadRoutes(app, engine, authServices, limits)
  registerPrincipalRoutes(app, engine, authServices, lanes, limits)
  registerApiKeyRoutes(app, engine, authServices, lanes, limits)
}
