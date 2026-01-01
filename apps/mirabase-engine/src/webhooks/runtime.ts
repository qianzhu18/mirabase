import { resolveWebhookSecretKey } from "../developer-api/config.js"
import { createWebhookSecretBox, type WebhookSecretBox } from "./secret.js"
import { resolveWebhookHost, type WebhookHostResolver } from "./target.js"
import { createHttpsWebhookTransport, type WebhookTransport } from "./transport.js"

/**
 * Webhook port on the engine. The encryption key lives only in the closure of `secrets`, not in `engine.env`. When the
 * feature is off or no key is configured, `secrets` is `undefined`: write endpoints return 503 `webhooks_unavailable`
 * and the worker gets no hooks. Transport and resolution are ports, so tests inject fakes and make no external
 * connections.
 */
export type WebhookRuntime = {
  readonly secrets: WebhookSecretBox | undefined
  readonly transport: WebhookTransport
  readonly resolveHost: WebhookHostResolver
}

export function createWebhookRuntime(env: Readonly<Record<string, string | undefined>>): WebhookRuntime {
  const key = resolveWebhookSecretKey(env)
  return {
    secrets: key === undefined ? undefined : createWebhookSecretBox(key),
    transport: createHttpsWebhookTransport(),
    resolveHost: resolveWebhookHost,
  }
}
