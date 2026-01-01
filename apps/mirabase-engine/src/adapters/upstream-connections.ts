import { Agent } from "undici"

/**
 * Keep-alive connections to the services this process calls (embedding, rerank, chat model, vector index).
 *
 * Node's `fetch` closes an idle connection after about 4 seconds unless the server says otherwise, so a tenant that
 * sends a request every few seconds pays a TCP and TLS handshake to every upstream on every request. The adapters
 * pass `upstreamRequestOptions()` to `fetch`, which carries one process-wide dispatcher that keeps idle connections
 * for `MIRABASE_UPSTREAM_KEEPALIVE_MS` (default 30 s) and opens at most `MIRABASE_UPSTREAM_MAX_CONNECTIONS`
 * connections per origin (default 64).
 *
 * - **Idle time.** 30 s is half the 60 s after which an AWS Application Load Balancer and most provider gateways
 *   close an idle connection, so this side normally closes first. A server that announces a shorter time
 *   (`Keep-Alive: timeout=N`) is obeyed; one that announces a longer time is capped at ours.
 * - **Bound.** More than the limit in flight to one origin wait for a free connection; the callers' own timeouts
 *   keep running while they wait. The default is above every in-process limit (embedding 16 requests in flight,
 *   worker loops, per-key retrieval limits).
 * - **No shared request state.** A connection carries nothing between requests: credentials travel in each
 *   request's headers, requests are not pipelined (one in flight per connection) and HTTP/2 is off.
 * - **No retry here.** A request that fails because the peer closed the connection is not resent by this module:
 *   whether the provider received (and billed) a `POST` cannot be told from this side, and the usage ledger counts
 *   one row per attempt. The vector-index transport retries once on its own (`search-projection/qdrant/transport.ts`),
 *   because every operation it sends is idempotent.
 * - **Off switch.** `MIRABASE_UPSTREAM_KEEPALIVE_MS=0` restores the runtime's default behaviour.
 */
export type UpstreamConnectionConfig = {
  /** How long an idle connection is kept, in milliseconds. 0 turns the shared dispatcher off. */
  readonly keepAliveMs: number
  /** The most connections kept open to one origin. */
  readonly maxConnectionsPerOrigin: number
}

export const DEFAULT_UPSTREAM_KEEPALIVE_MS = 30_000
export const DEFAULT_UPSTREAM_MAX_CONNECTIONS = 64
const MAX_UPSTREAM_KEEPALIVE_MS = 600_000
const MAX_UPSTREAM_CONNECTIONS = 1_024

function readInteger(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = env[key]?.trim()
  if (raw === undefined || raw === "") return fallback
  const value = Number(raw)
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${key}=${raw} is invalid: expected an integer from ${min} to ${max} (default ${fallback})`)
  }
  return value
}

export function resolveUpstreamConnectionConfig(env: Readonly<Record<string, string | undefined>>): UpstreamConnectionConfig {
  return {
    keepAliveMs: readInteger(env, "MIRABASE_UPSTREAM_KEEPALIVE_MS", DEFAULT_UPSTREAM_KEEPALIVE_MS, 0, MAX_UPSTREAM_KEEPALIVE_MS),
    maxConnectionsPerOrigin: readInteger(env, "MIRABASE_UPSTREAM_MAX_CONNECTIONS", DEFAULT_UPSTREAM_MAX_CONNECTIONS, 1, MAX_UPSTREAM_CONNECTIONS),
  }
}

/** A dispatcher with the given limits. Exported for tests; runtime code uses `upstreamRequestOptions`. */
export function createUpstreamDispatcher(config: UpstreamConnectionConfig): Agent {
  return new Agent({
    keepAliveTimeout: config.keepAliveMs,
    // A server's `Keep-Alive: timeout` hint may shorten the idle time, never lengthen it.
    keepAliveMaxTimeout: config.keepAliveMs,
    connections: config.maxConnectionsPerOrigin,
    pipelining: 1,
    allowH2: false,
  })
}

type State = { readonly dispatcher: Agent | undefined }

let state: State | undefined

/**
 * The extra field of `fetch`'s second argument. The runtime's `fetch` reads `dispatcher` from it; this project's
 * `RequestInit` type does not declare the field, so callers spread this object into their init.
 */
export type UpstreamRequestOptions = { readonly dispatcher?: Agent }

/**
 * Spread into the `fetch` init of a call to an upstream service. The dispatcher is created on first use from the
 * process environment (validated at boot by `resolveUpstreamConnectionConfig` in `server-runtime.ts`).
 */
export function upstreamRequestOptions(): UpstreamRequestOptions {
  state ??= buildState(resolveUpstreamConnectionConfig(process.env))
  return state.dispatcher === undefined ? {} : { dispatcher: state.dispatcher }
}

function buildState(config: UpstreamConnectionConfig): State {
  return { dispatcher: config.keepAliveMs === 0 ? undefined : createUpstreamDispatcher(config) }
}

/**
 * Closes the shared dispatcher: idle connections close at once, requests in flight finish first. Called on shutdown
 * inside the bounded close; a later call to `upstreamRequestOptions` builds a new dispatcher.
 */
export async function closeUpstreamConnections(): Promise<void> {
  const current = state
  state = undefined
  await current?.dispatcher?.close()
}
