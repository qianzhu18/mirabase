import type { EventClassifier, FactExtractor, InsightProvider } from "./llm.js"

/**
 * Per-process, per-minute request budget for background model calls (classification, summary, distillation): one token
 * bucket shared by all three.
 *
 * Without it the only limit on concurrent model calls is the number of side-stage workers, and the provider's
 * per-minute limit is discovered through 429s, whose backoff is minute-level. Calls are therefore queued before
 * sending: tokens refill at `MIRABASE_LLM_BACKGROUND_RPM / 60` per second, up to one and a half seconds' worth (at
 * least 4). A caller without a token waits, holding no connection or lock, since the wait is outside the job's
 * transaction. A job canceled while waiting gives up at once.
 *
 * Only adapters built from env are wrapped; injected test doubles are unaffected. Answers do not pass through it: they
 * have their own slots (`waitForCloudAnswerLease`). The budget is per process, so set it to the provider's account
 * limit divided by the number of worker processes.
 */
const MAX_LLM_BACKGROUND_RPM = 100_000

/**
 * Returns the configured budget, or `undefined` (unlimited) when unset or invalid; then model calls are limited only by
 * the number of workers. See `docs/runbooks/ingest-capacity.md`.
 */
export function resolveLlmBackgroundRpm(env: Readonly<Record<string, string | undefined>>): number | undefined {
  const raw = env["MIRABASE_LLM_BACKGROUND_RPM"]?.trim()
  if (raw === undefined || raw === "") return undefined
  const value = Number(raw)
  return Number.isInteger(value) && value >= 1 && value <= MAX_LLM_BACKGROUND_RPM ? value : undefined
}

export type CallBudget = {
  /** Resolves once a token is acquired; throws the signal's reason when `signal` aborts. */
  readonly acquire: (signal?: AbortSignal) => Promise<void>
}

export function createCallBudget(perMinute: number, now: () => number = Date.now): CallBudget {
  const perMs = perMinute / 60_000
  const capacity = Math.max(4, Math.ceil(perMinute / 40))
  let tokens = capacity
  let updatedAt = now()
  /** First come, first served: waiters acquire in order and newcomers do not jump the queue. */
  let tail: Promise<void> = Promise.resolve()
  const refill = (): void => {
    const at = now()
    tokens = Math.min(capacity, tokens + (at - updatedAt) * perMs)
    updatedAt = at
  }
  const take = async (signal?: AbortSignal): Promise<void> => {
    for (;;) {
      signal?.throwIfAborted()
      refill()
      if (tokens >= 1) {
        tokens -= 1
        return
      }
      const waitMs = Math.ceil((1 - tokens) / perMs)
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(done, waitMs)
        function done(): void {
          signal?.removeEventListener("abort", aborted)
          resolve()
        }
        function aborted(): void {
          clearTimeout(timer)
          reject(signal?.reason instanceof Error ? signal.reason : new Error("aborted"))
        }
        signal?.addEventListener("abort", aborted, { once: true })
      })
    }
  }
  return {
    acquire(signal) {
      const turn = tail.then(() => take(signal))
      tail = turn.catch(() => undefined)
      return turn
    },
  }
}

export function classifierWithBudget(inner: EventClassifier, budget: CallBudget): EventClassifier {
  return {
    ...(inner.configured === undefined ? {} : { configured: inner.configured }),
    classifyEvents: async (prompt, signal) => {
      await budget.acquire(signal)
      return inner.classifyEvents(prompt, signal)
    },
  }
}

export function insightWithBudget(inner: InsightProvider, budget: CallBudget): InsightProvider {
  return {
    ...(inner.configured === undefined ? {} : { configured: inner.configured }),
    generateInsight: async (prompt, signal) => {
      await budget.acquire(signal)
      return inner.generateInsight(prompt, signal)
    },
  }
}

export function extractorWithBudget(inner: FactExtractor, budget: CallBudget): FactExtractor {
  return {
    ...(inner.configured === undefined ? {} : { configured: inner.configured }),
    extractFacts: async (prompt, signal, systemPrompt) => {
      await budget.acquire(signal)
      return inner.extractFacts(prompt, signal, systemPrompt)
    },
  }
}
