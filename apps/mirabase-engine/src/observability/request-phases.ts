import { AsyncLocalStorage } from "node:async_hooks"

/**
 * Per-request phase timings: where the server time of one request went (object store, the two write transactions,
 * embedding, rerank, the answer model, …). The access log line (`http.request`) carries them as `phases`, and with
 * `MIRABASE_SERVER_TIMING=on` the response carries a standard `Server-Timing` header, so a slow call can be split without
 * guessing from configuration differences.
 *
 * Only fixed phase names from code are recorded (never ids, paths or text), at most `MAX_PHASES` per request. A phase
 * that runs several times in one request is summed and counted. Timing a phase outside a request is a no-op.
 */
export type RequestPhases = Map<string, { ms: number; count: number }>

const storage = new AsyncLocalStorage<RequestPhases>()

const MAX_PHASES = 24
const PHASE_NAME = /^[a-z][a-z0-9_.]{0,47}$/u

export function runWithRequestPhases<T>(phases: RequestPhases, run: () => T): T {
  return storage.run(phases, run)
}

/** Adds `ms` to the phase `name` of the current request. */
export function recordPhase(name: string, ms: number): void {
  const phases = storage.getStore()
  if (phases === undefined || !PHASE_NAME.test(name)) return
  const current = phases.get(name)
  if (current !== undefined) {
    current.ms += ms
    current.count += 1
    return
  }
  if (phases.size >= MAX_PHASES) return
  phases.set(name, { ms, count: 1 })
}

/** Times `run` as phase `name` of the current request (success and failure both count). */
export async function timePhase<T>(name: string, run: () => Promise<T>): Promise<T> {
  if (storage.getStore() === undefined) return run()
  const started = performance.now()
  try {
    return await run()
  } finally {
    recordPhase(name, performance.now() - started)
  }
}

/**
 * Log form (log fields are flat): `name=ms` rounded to 0.1 ms, `name=ms*count` when a phase ran more than once, joined
 * with spaces, for example `write.check=21.4 write.original=16.0 write.commit=48.2`.
 */
export function phasesLogField(phases: RequestPhases): string | undefined {
  if (phases.size === 0) return undefined
  return [...phases].map(([name, { ms, count }]) => `${name}=${(Math.round(ms * 10) / 10).toString()}${count > 1 ? `*${count.toString()}` : ""}`).join(" ")
}

/** `Server-Timing` header value (RFC 8673 syntax: `name;dur=ms`). Dots are not tokens there, so they become `-`. */
export function serverTimingHeader(phases: RequestPhases, totalMs: number): string {
  const parts = [...phases].map(([name, { ms }]) => `${name.replaceAll(".", "-")};dur=${(Math.round(ms * 10) / 10).toString()}`)
  parts.push(`total;dur=${(Math.round(totalMs * 10) / 10).toString()}`)
  return parts.join(", ")
}

export function serverTimingEnabled(env: Readonly<Record<string, string | undefined>>): boolean {
  const raw = env["MIRABASE_SERVER_TIMING"]?.trim().toLowerCase()
  return raw === "on" || raw === "true" || raw === "1"
}
