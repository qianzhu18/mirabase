/** A normalized abort failure for signals carrying a non-Error reason. */
export class AbortError extends Error {
  override readonly name = "AbortError"

  constructor(readonly reason?: unknown) {
    const message = reason instanceof Error ? reason.message : "The operation was aborted"
    super(message, reason === undefined ? undefined : { cause: reason })
  }
}

/** Preserve an Error reason; normalize arbitrary reasons to an identifiable AbortError. */
export function abortReason(signal: AbortSignal): Error {
  const reason: unknown = signal.reason
  return reason instanceof Error ? reason : new AbortError(reason)
}

export function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw abortReason(signal)
}

/** Race an operation with a signal and remove the listener on every settlement path. */
export async function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return promise
  // Attach a handler first: if the signal is already aborted, the throw below leaves nobody awaiting `promise`, and its
  // later rejection would be an unhandled rejection, which `server-runtime.ts` treats as fatal. The caller still gets
  // the result below; nothing is swallowed.
  promise.catch(() => undefined)
  throwIfAborted(signal)

  let removeListener: (() => void) | undefined
  const aborted = new Promise<never>((_resolve, reject) => {
    const onAbort = (): void => reject(abortReason(signal))
    signal.addEventListener("abort", onAbort, { once: true })
    removeListener = () => signal.removeEventListener("abort", onAbort)
    if (signal.aborted) onAbort()
  })
  try {
    return await Promise.race([promise, aborted])
  } finally {
    removeListener?.()
  }
}

export type AbortScope = {
  readonly signal: AbortSignal
  dispose(): void
}

/** Combine caller cancellation with a provider-owned timeout, with explicit cleanup. */
export function composeAbortSignal(parent: AbortSignal | undefined, timeoutMs: number): AbortScope {
  const controller = new AbortController()
  let timeout: ReturnType<typeof setTimeout> | undefined
  let removeParentListener: (() => void) | undefined

  if (parent !== undefined) {
    const onParentAbort = (): void => controller.abort(abortReason(parent))
    parent.addEventListener("abort", onParentAbort, { once: true })
    removeParentListener = () => parent.removeEventListener("abort", onParentAbort)
    if (parent.aborted) onParentAbort()
  }

  timeout = setTimeout(() => {
    controller.abort(new DOMException("The operation timed out", "TimeoutError"))
  }, timeoutMs)

  return {
    signal: controller.signal,
    dispose() {
      if (timeout !== undefined) clearTimeout(timeout)
      removeParentListener?.()
    },
  }
}
