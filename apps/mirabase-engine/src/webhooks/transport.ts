import type { IncomingMessage } from "node:http"
import { request as httpsRequest } from "node:https"

import { pinnedLookup } from "../adapters/snapshot.js"

/**
 * Outbound port for webhooks: one HTTPS `POST` with the connection pinned to the validated addresses (`lookup` returns
 * only them, against DNS rebinding). Redirects are not followed (`https.request` does not follow them, and the caller
 * counts a 3xx as a failure). At most 4 KiB of the response body is read and discarded, never stored. The caller's
 * `signal` sets the time limit (`AbortSignal.timeout(10_000)` covers resolution, connection and response). Tests inject
 * a fake and make no external connections.
 */

export type WebhookErrorCode = "timeout" | "network" | "blocked_address" | "http_status" | "tls"

/** Error of a failed attempt. `code` is a closed set stored in `webhook_deliveries.error_code`. */
export class WebhookAttemptError extends Error {
  override readonly name = "WebhookAttemptError"

  constructor(readonly code: WebhookErrorCode, message: string, options?: ErrorOptions) {
    super(message, options)
  }
}

export type WebhookRequest = {
  readonly url: URL
  /** Addresses resolved and validated before delivery. The connection goes only to them. */
  readonly addresses: readonly string[]
  readonly headers: Readonly<Record<string, string>>
  readonly body: string
  readonly signal: AbortSignal
}

export type WebhookResponse = { readonly status: number }

export type WebhookTransport = {
  readonly post: (request: WebhookRequest) => Promise<WebhookResponse>
}

export const WEBHOOK_TIMEOUT_MS = 10_000
export const WEBHOOK_MAX_RESPONSE_BYTES = 4096

const TLS_CODE = /^(ERR_TLS_|ERR_SSL_|ERR_OSSL|CERT_|UNABLE_TO_|DEPTH_ZERO_|SELF_SIGNED_|HOSTNAME_MISMATCH|EPROTO$)/u

/**
 * Classifies a connection error: `timeout` when the time limit fired, `tls` for certificate and handshake errors,
 * `network` otherwise.
 */
export function classifyTransportError(error: unknown, signal: AbortSignal): WebhookAttemptError {
  if (error instanceof WebhookAttemptError) return error
  if (signal.aborted) {
    const reason: unknown = signal.reason
    const timedOut = reason instanceof Error && reason.name === "TimeoutError"
    return new WebhookAttemptError(timedOut ? "timeout" : "network", timedOut ? "webhook request timed out" : "webhook request aborted", { cause: error })
  }
  const code = typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" ? error.code : ""
  if (TLS_CODE.test(code)) return new WebhookAttemptError("tls", "webhook TLS handshake failed", { cause: error })
  return new WebhookAttemptError("network", "webhook connection failed", { cause: error })
}

/** Reads at most 4 KiB and disconnects: the receiver's response is not stored and must not hold up the worker. */
function drain(response: IncomingMessage): Promise<void> {
  return new Promise((resolve) => {
    let read = 0
    response.on("data", (chunk: Buffer) => {
      read += chunk.length
      if (read > WEBHOOK_MAX_RESPONSE_BYTES) response.destroy()
    })
    response.once("end", () => resolve())
    response.once("close", () => resolve())
    response.once("error", () => resolve())
  })
}

export function createHttpsWebhookTransport(): WebhookTransport {
  return {
    post: (input) => new Promise<WebhookResponse>((resolve, reject) => {
      if (input.url.protocol !== "https:") {
        reject(new WebhookAttemptError("blocked_address", "webhook URL must use https"))
        return
      }
      if (input.addresses.length === 0) {
        reject(new WebhookAttemptError("network", "webhook host has no validated address"))
        return
      }
      const request = httpsRequest(input.url, {
        method: "POST",
        headers: { ...input.headers, "content-length": String(Buffer.byteLength(input.body, "utf8")) },
        lookup: pinnedLookup(input.addresses),
        signal: input.signal,
        // Connections are not reused: each delivery connects to the addresses validated for it.
        agent: false,
      }, (response) => {
        const status = response.statusCode
        void drain(response).then(() => {
          if (status === undefined) reject(new WebhookAttemptError("network", "webhook response has no status"))
          else resolve({ status })
        })
      })
      request.once("error", (error) => reject(classifyTransportError(error, input.signal)))
      request.end(input.body)
    }),
  }
}
