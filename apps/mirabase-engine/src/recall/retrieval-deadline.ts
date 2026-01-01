import { EngineError } from "../engine-error.js"

export const RETRIEVAL_DEADLINE_EXCEEDED = Symbol("retrieval_deadline_exceeded")
const RETRIEVAL_ABORTED = Symbol("retrieval_aborted")

/**
 * Does not start new work after the budget is spent; still handles the settlement of the underlying promise after a
 * timeout or cancellation.
 */
export async function runBeforeRetrievalDeadline<T>(options: {
  readonly deadlineAtMs: number
  readonly work: () => Promise<T>
  readonly onDetached?: (settled: Promise<void>) => void
  readonly signal?: AbortSignal
}): Promise<T | typeof RETRIEVAL_DEADLINE_EXCEEDED> {
  const { deadlineAtMs, work, onDetached, signal } = options
  signal?.throwIfAborted()
  const budgetMs = deadlineAtMs - Date.now()
  if (budgetMs <= 0) return RETRIEVAL_DEADLINE_EXCEEDED
  const pending = work()
  const settled = pending.then(() => undefined, () => undefined)
  let timer: ReturnType<typeof setTimeout> | undefined
  let abort = (): void => undefined
  try {
    const aborted = new Promise<typeof RETRIEVAL_ABORTED>((resolve) => {
      abort = () => resolve(RETRIEVAL_ABORTED)
      signal?.addEventListener("abort", abort, { once: true })
      if (signal?.aborted) abort()
    })
    const result = await Promise.race([
      pending,
      new Promise<typeof RETRIEVAL_DEADLINE_EXCEEDED>((resolve) => {
        timer = setTimeout(() => resolve(RETRIEVAL_DEADLINE_EXCEEDED), budgetMs)
      }),
      ...(signal === undefined ? [] : [aborted]),
    ])
    if (result === RETRIEVAL_DEADLINE_EXCEEDED || result === RETRIEVAL_ABORTED) {
      onDetached?.(settled)
    }
    if (result === RETRIEVAL_ABORTED) {
      signal?.throwIfAborted()
      throw new DOMException("request aborted", "AbortError")
    }
    return result
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    signal?.removeEventListener("abort", abort)
  }
}

export function retrievalDeadlineError(): EngineError {
  return new EngineError("deadline_exceeded", 504, "retrieval exceeded deadline_ms", "deadline_ms")
}
