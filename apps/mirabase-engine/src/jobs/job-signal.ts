import { AsyncLocalStorage } from "node:async_hooks"

/**
 * Abort signal of the job that is currently running.
 *
 * Cancelling a running job only records `cancel_requested_at`, and the lease fence rejects its commit; but an OCR or
 * transcription run can take hours. The heartbeat sees the cancel request or the lost lease and aborts this signal, and
 * the parser passes it to the host command so the whole process group stops.
 *
 * `AsyncLocalStorage` is used so the public `ParserAdapters` signature stays unchanged. `run` takes a callback for the
 * same reason as `runInTenantScope`: `enterWith` inside an awaited function is not visible to the caller.
 */
const storage = new AsyncLocalStorage<AbortSignal>()

export function runWithJobSignal<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
  return storage.run(signal, run)
}

/** Returns undefined outside a job (parsers called on the request path, tests): nothing is aborted. */
export function currentJobSignal(): AbortSignal | undefined {
  return storage.getStore()
}
