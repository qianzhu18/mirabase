/**
 * HTTP drain for scale-in and rolling updates: `/ready` turns 503, the server stops accepting connections and waits for
 * in-flight requests, drops what is left when the budget ends, and then the bounded close runs.
 *
 * A load balancer normally deregisters the target before SIGTERM, so there is usually nothing in flight. The drain
 * covers deregistration and signal arriving together, and requests longer than the deregistration window such as
 * streamed answers.
 *
 * With 0 (the default) nothing changes: `/ready` stays up, the server is not closed, and only workers drain (see
 * `shutdownDrainStep`).
 *
 * Node's `server.close()` closes only the keep-alive connections that are idle at that moment; a connection that
 * finishes its request later stays open and blocks the close callback. Idle connections are therefore closed again
 * every `IDLE_SWEEP_MS`, and `closeAllConnections()` drops the rest when the budget ends.
 */
export const MAX_HTTP_DRAIN_SECONDS = 600

export function resolveHttpDrainMs(env: Readonly<Record<string, string | undefined>>): number {
  const raw = env["MIRABASE_HTTP_DRAIN_SECONDS"]?.trim()
  if (raw === undefined || raw === "") return 0
  const seconds = Number(raw)
  if (!Number.isInteger(seconds) || seconds < 0 || seconds > MAX_HTTP_DRAIN_SECONDS) {
    throw new Error(`MIRABASE_HTTP_DRAIN_SECONDS=${raw} is invalid; expected an integer from 0 to ${String(MAX_HTTP_DRAIN_SECONDS)}`)
  }
  return seconds * 1000
}

/** `serve()` returns an HTTP/1 or HTTP/2 server; only HTTP/1, which the engine uses, has `closeAllConnections`. */
export type DrainableServer = {
  close(callback?: (error?: Error) => void): unknown
  closeAllConnections?: () => void
  closeIdleConnections?: () => void
}

const IDLE_SWEEP_MS = 250

export type HttpDrain = {
  /** True once the signal has arrived; read by the readiness probe. */
  readonly draining: () => boolean
  /**
   * Stops accepting connections and waits up to `budgetMs` for in-flight requests. Stops waiting when `signal` aborts.
   */
  drain(server: DrainableServer | undefined, budgetMs: number, signal?: AbortSignal): Promise<"drained" | "timed_out" | "aborted">
}

export function createHttpDrain(): HttpDrain {
  let draining = false
  return {
    draining: () => draining,
    async drain(server, budgetMs, signal) {
      if (budgetMs <= 0) return "drained"
      draining = true
      if (server === undefined) return "drained"
      const closed = new Promise<"drained">((resolve) => server.close(() => resolve("drained")))
      if (signal?.aborted === true) {
        server.closeAllConnections?.()
        return "aborted"
      }
      let timer: ReturnType<typeof setTimeout> | undefined
      const timedOut = new Promise<"timed_out">((resolve) => { timer = setTimeout(() => resolve("timed_out"), budgetMs) })
      const aborted = new Promise<"aborted">((resolve) => signal?.addEventListener("abort", () => resolve("aborted"), { once: true }))
      const sweep = setInterval(() => server.closeIdleConnections?.(), IDLE_SWEEP_MS)
      const outcome = await Promise.race([closed, timedOut, aborted])
      clearTimeout(timer)
      clearInterval(sweep)
      if (outcome !== "drained") server.closeAllConnections?.()
      return outcome
    },
  }
}

export type DrainStep = (signal: AbortSignal) => Promise<unknown>

/**
 * The drain step of shutdown. With `httpDrainMs` 0 it returns the worker step unchanged (or none without a worker);
 * above 0, HTTP and workers drain together.
 */
export function shutdownDrainStep(options: {
  readonly httpDrain: HttpDrain
  readonly httpDrainMs: number
  readonly server: DrainableServer | undefined
  readonly workerDrain: DrainStep | undefined
}): DrainStep | undefined {
  const { httpDrain, httpDrainMs, server, workerDrain } = options
  if (httpDrainMs <= 0) return workerDrain
  return (signal) => Promise.all([httpDrain.drain(server, httpDrainMs, signal), workerDrain?.(signal)])
}
