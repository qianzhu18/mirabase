import { createWebhookSecretBox } from "../webhooks/secret.js"
import { runWebhookDeliveries, type WebhookDeliveryHooks } from "../cloud-api/webhooks/index.js"
import type { WebhookRuntime } from "../webhooks/runtime.js"
import type { WebhookRequest, WebhookTransport } from "../webhooks/transport.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV, fileClient, type FileClient, type Json } from "./file-test-support.js"
import { TREE_SPACE, TREE_TENANT } from "./tree-test-support.js"
import { ok } from "./write-root-test-support.js"

// Test fixture for webhooks. Transport and DNS resolution are stubs with no outside network. Alice is the owner and
// carol an editor.
// The executor does not run in the background: tests call `runWebhookDeliveries`, and the `beforeSend` hook and gates
// in the stub transport decide the interleaving, with no sleeping.

export const SPACE = `/v2/spaces/${TREE_SPACE}`
export const WEBHOOKS = `${SPACE}/webhooks`
export const WEBHOOK_KEY = Buffer.alloc(32, 7)
export const PUBLIC_ADDRESS = "93.184.216.34"

export type Sent = WebhookRequest & { readonly payload: Payload }

export type Payload = {
  readonly type: string
  readonly webhook_id: string
  readonly delivery_id: string
  readonly space_id: string
  readonly cursor: string
  readonly events: readonly { readonly seq: number; readonly op: string; readonly entry_id: string; readonly path?: string }[]
}

export type Webhook = {
  readonly id: string
  readonly space_id: string
  readonly url: string
  readonly ops: readonly string[]
  readonly description?: string
  readonly status: string
  readonly disabled_reason?: string
  readonly cursor: string
  readonly consecutive_failures: number
  readonly last_success_at?: string
  readonly last_failure_at?: string
  readonly next_attempt_at?: string
  readonly created_by_principal_id: string
  readonly created_at: string
  readonly updated_at: string
  readonly secret?: string
}

export type Delivery = {
  readonly id: string
  readonly delivery_id: string
  readonly first_seq: number
  readonly last_seq: number
  readonly event_count: number
  readonly attempt: number
  readonly outcome: string
  readonly http_status?: number
  readonly error_code?: string
  readonly duration_ms: number
}

/** Stub transport: records every send and replies as `reply` decides (204 by default). */
export type StubTransport = WebhookTransport & {
  readonly sent: Sent[]
  reply: (request: Sent) => number | Promise<number>
}

export function stubTransport(): StubTransport {
  const stub: StubTransport = {
    sent: [],
    reply: () => 204,
    post: async (request) => {
      const sent: Sent = { ...request, payload: JSON.parse(request.body) as Payload }
      stub.sent.push(sent)
      return { status: await stub.reply(sent) }
    },
  }
  return stub
}

export type WebhookWorld = {
  readonly fixture: ApiKeyFixture
  readonly app: ApiKeyFixture["app"]
  readonly admin: SeededApiKey
  readonly carol: SeededApiKey
  readonly files: FileClient
  readonly transport: StubTransport
  /** What each host name resolves to; tests can change it. The default is a public address. */
  readonly answers: Map<string, readonly string[]>
}

export async function openWebhookWorld(options: {
  readonly secrets?: boolean
  readonly engineEnv?: Readonly<Record<string, string>>
} = {}): Promise<WebhookWorld> {
  const transport = stubTransport()
  const answers = new Map<string, readonly string[]>()
  const webhooks: WebhookRuntime = {
    secrets: options.secrets === false ? undefined : createWebhookSecretBox(WEBHOOK_KEY),
    transport,
    resolveHost: (hostname) => Promise.resolve(answers.get(hostname) ?? [PUBLIC_ADDRESS]),
  }
  const env = options.engineEnv ?? FILE_ENV
  const fixture = await createApiKeyFixture({
    engineEnv: env, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
    engineOverrides: { webhooks },
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  await fixture.admin.query(
    "INSERT INTO space_acl (tenant, space_id, principal_id, role) VALUES ($1, $2, 'principal-carol', 'editor')",
    [TREE_TENANT, TREE_SPACE],
  )
  const admin = await fixture.seedKey({ principalId: "principal-alice" })
  const carol = await fixture.seedKey({ principalId: "principal-carol" })
  const app = fixture.appWithEnv(env)
  return { fixture, app, admin, carol, files: fileClient(app, () => admin.token), transport, answers }
}

export function send(world: WebhookWorld, method: string, path: string, body?: unknown, token = world.admin.token, headers: Readonly<Record<string, string>> = {}): Promise<Response> {
  return Promise.resolve(world.app.request(path, {
    method, headers: keyHeaders(token, headers), ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }))
}

export async function createHook(world: WebhookWorld, body: Json = {}, token = world.admin.token, headers: Readonly<Record<string, string>> = {}): Promise<Webhook> {
  return ok<Webhook>(await send(world, "POST", WEBHOOKS, { url: "https://hooks.example.com/in", ...body }, token, headers), 201)
}

export async function readHook(world: WebhookWorld, id: string): Promise<Webhook> {
  return ok<Webhook>(await send(world, "GET", `/v2/webhooks/${id}`))
}

export async function deliveries(world: WebhookWorld, id: string): Promise<readonly Delivery[]> {
  return (await ok<{ data: readonly Delivery[] }>(await send(world, "GET", `/v2/webhooks/${id}/deliveries`))).data
}

export function deliver(world: WebhookWorld, hooks?: WebhookDeliveryHooks): Promise<number> {
  return runWebhookDeliveries(world.fixture.engine, { concurrency: 1, ...(hooks === undefined ? {} : { hooks }) })
}

/**
 * Makes the backoff due by moving the next attempt to now. The backoff itself is computed in SQL; the test only skips
 * the wait.
 */
export async function due(world: WebhookWorld, id: string): Promise<void> {
  await world.fixture.admin.query("UPDATE webhooks SET next_attempt_at = now() WHERE id = $1 AND status = 'active'", [id])
}

export async function column<T>(world: WebhookWorld, sql: string, params: readonly unknown[]): Promise<T | undefined> {
  return (await world.fixture.admin.query<{ value: T }>(sql, params)).rows[0]?.value
}
