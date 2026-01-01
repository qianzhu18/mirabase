import type { Context, Hono } from "hono"

import type { Engine } from "../../engine.js"
import { EngineError } from "../../engine-error.js"
import { requireCapability, type AuthContext, type AuthServices } from "../../access/auth/index.js"
import { parseCloudResourceId } from "../../requests/cloud-resource-input.js"
import { assertDelegatedSpaces } from "../delegation-bounds.js"
import { developerSpaceId } from "../developer-default-space.js"
import { withSpaceWriteSlot, type DeveloperLimiter } from "../developer-limits.js"
import { authenticateCloudRequest, parseCloudInput, readCloudJson, type CloudHonoEnv } from "../http.js"
import {
  createWebhook, CreateWebhookRequestSchema, CreateWebhookWithProcessingRequestSchema, deleteWebhookCommand, developerDelivery, developerWebhook, rotateWebhookSecret,
  updateWebhookCommand, UpdateWebhookRequestSchema, UpdateWebhookWithProcessingRequestSchema,
} from "../webhooks/commands.js"
import {
  listCursor, listDeliveries, listWebhooks, parseListCursor, readWebhook, webhookNotFound, type WebhookRow,
} from "../../webhooks/store.js"
import { parseDeveloperPage } from "./developer-page.js"
import { requireVisibleSpace } from "./developer-space-routes.js"

/**
 * Webhooks: `POST/GET /v2/spaces/{s}/webhooks`, `GET/PATCH/DELETE /v2/webhooks/{id}`, `POST
 * /v2/webhooks/{id}/rotate-secret`, `GET /v2/webhooks/{id}/deliveries`. Managing and reading both need
 * `knowledge:manage` and Space ownership. Delivery runs in the worker (`cloud-api/webhooks/`), not on the request path.
 */

const WEBHOOKS = "/v2/spaces/:space_id/webhooks"
const WEBHOOK = "/v2/webhooks/:webhook_id"

function webhookIdOf(context: Context<CloudHonoEnv>): string {
  return parseCloudResourceId(context.req.param("webhook_id") ?? "", "webhook_id")
}

/** Reads are owner-only too. An invisible Space is 404; visible but not owned is 403. */
async function requireOwnedSpace(engine: Engine, auth: AuthContext, spaceId: string): Promise<void> {
  assertDelegatedSpaces(auth, [spaceId])
  const space = await requireVisibleSpace(engine, auth, spaceId)
  if (space.access_role !== "owner") throw new EngineError("forbidden", 403, "only the Space owner manages its webhooks", "space_id")
}

/**
 * The path has no Space: the subscription is read first to get its Space; a subscription in an invisible Space is the
 * same 404 as a missing one.
 */
async function requireOwnedWebhook(engine: Engine, auth: AuthContext, webhookId: string): Promise<WebhookRow> {
  const row = await readWebhook(engine.db, auth.tenant_id, webhookId)
  if (row === undefined) throw webhookNotFound()
  try {
    await requireOwnedSpace(engine, auth, row.space_id)
  } catch (error) {
    if (error instanceof EngineError && error.status === 404) throw webhookNotFound()
    throw error
  }
  return row
}

function registerWebhookReads(app: Hono<CloudHonoEnv>, engine: Engine, authServices: AuthServices): void {
  app.get(WEBHOOKS, async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    requireCapability(auth, "knowledge:manage")
    const spaceId = developerSpaceId(context)
    const { limit, cursor } = parseDeveloperPage(context.req.queries())
    await requireOwnedSpace(engine, auth, spaceId)
    const rows = await listWebhooks(engine.db, { tenantId: auth.tenant_id, spaceId }, {
      limit: limit + 1, ...(cursor === undefined ? {} : { cursor: parseListCursor(cursor, "whk_") }),
    })
    const page = rows.slice(0, limit)
    const last = page.at(-1)
    return context.json({
      data: page.map(developerWebhook),
      ...(rows.length > limit && last !== undefined ? { next_cursor: listCursor(last) } : {}),
    })
  })

  app.get(WEBHOOK, async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    requireCapability(auth, "knowledge:manage")
    return context.json(developerWebhook(await requireOwnedWebhook(engine, auth, webhookIdOf(context))))
  })

  app.get(`${WEBHOOK}/deliveries`, async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    requireCapability(auth, "knowledge:manage")
    const webhookId = webhookIdOf(context)
    const { limit, cursor } = parseDeveloperPage(context.req.queries())
    await requireOwnedWebhook(engine, auth, webhookId)
    const rows = await listDeliveries(engine.db, auth.tenant_id, webhookId, {
      limit: limit + 1, ...(cursor === undefined ? {} : { cursor: parseListCursor(cursor, "wha_") }),
    })
    const page = rows.slice(0, limit)
    const last = page.at(-1)
    return context.json({
      data: page.map(developerDelivery),
      ...(rows.length > limit && last !== undefined ? { next_cursor: listCursor(last) } : {}),
    })
  })
}

function registerWebhookWrites(app: Hono<CloudHonoEnv>, engine: Engine, authServices: AuthServices, limiter: DeveloperLimiter): void {
  app.post(WEBHOOKS, async (context) => {
    const raw = await readCloudJson(context)
    const auth = await authenticateCloudRequest(context, authServices, raw)
    requireCapability(auth, "knowledge:manage")
    // Deliveries carry content: delivery checks `knowledge:read` against the key that created the subscription
    // (`deliver.ts`), and without it the subscription is disabled at its first delivery. Refuse here instead of
    // accepting a configuration that can never deliver.
    requireCapability(auth, "knowledge:read")
    const spaceId = developerSpaceId(context)
    const input = engine.changeFeed.processingEvents
      ? parseCloudInput(CreateWebhookWithProcessingRequestSchema, raw)
      : parseCloudInput(CreateWebhookRequestSchema, raw)
    // First check without a lock: visible but not owned is 403, the same response as for reads. `lockOwnedSpace` checks
    // again inside the transaction.
    await requireOwnedSpace(engine, auth, spaceId)
    const body = await withSpaceWriteSlot(limiter, auth, spaceId, () => createWebhook(engine, auth, {
      spaceId, input, idempotencyKey: context.req.header("idempotency-key"),
    }))
    return context.json(body, 201)
  })

  app.patch(WEBHOOK, async (context) => {
    const raw = await readCloudJson(context)
    const auth = await authenticateCloudRequest(context, authServices, raw)
    requireCapability(auth, "knowledge:manage")
    const webhookId = webhookIdOf(context)
    const input = engine.changeFeed.processingEvents
      ? parseCloudInput(UpdateWebhookWithProcessingRequestSchema, raw)
      : parseCloudInput(UpdateWebhookRequestSchema, raw)
    // Reactivating has the same requirement as creating.
    if (input.status === "active") requireCapability(auth, "knowledge:read")
    const row = await requireOwnedWebhook(engine, auth, webhookId)
    const body = await withSpaceWriteSlot(limiter, auth, row.space_id, () => updateWebhookCommand(engine, auth, {
      spaceId: row.space_id, webhookId, input, idempotencyKey: context.req.header("idempotency-key"),
    }))
    return context.json(body)
  })

  app.delete(WEBHOOK, async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    requireCapability(auth, "knowledge:manage")
    const webhookId = webhookIdOf(context)
    const row = await requireOwnedWebhook(engine, auth, webhookId)
    await withSpaceWriteSlot(limiter, auth, row.space_id, () => deleteWebhookCommand(engine, auth, { spaceId: row.space_id, webhookId }))
    return context.body(null, 204)
  })

  app.post(`${WEBHOOK}/rotate-secret`, async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    requireCapability(auth, "knowledge:manage")
    const webhookId = webhookIdOf(context)
    const row = await requireOwnedWebhook(engine, auth, webhookId)
    const body = await withSpaceWriteSlot(limiter, auth, row.space_id, () => rotateWebhookSecret(engine, auth, {
      spaceId: row.space_id, webhookId, idempotencyKey: context.req.header("idempotency-key"),
    }))
    return context.json(body)
  })
}

export function registerDeveloperWebhookRoutes(
  app: Hono<CloudHonoEnv>,
  engine: Engine,
  authServices: AuthServices,
  lanes: { readonly servesReads: boolean; readonly servesWrites: boolean },
  limiter: DeveloperLimiter,
): void {
  if (lanes.servesReads) registerWebhookReads(app, engine, authServices)
  if (lanes.servesWrites) registerWebhookWrites(app, engine, authServices, limiter)
}
