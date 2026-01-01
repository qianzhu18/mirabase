// Bounded retry of a tool call that hit the per-principal retrieval slot limit. Shared by the App and developer MCP
// tool sets.
import type { CloudResourceResult } from "./resource-bridge.js"

/**
 * A principal has 2 concurrent retrieval slots (`retrieval-concurrency.ts`, a per-process load safeguard). Agent
 * clients send tool calls in parallel, and the third would get 429 at once. This waits for a slot within a bounded
 * budget instead of raising the limit, so the safeguard is unchanged but its rejection does not go straight to the
 * model. The budget is far below the 55 s upstream deadline of the App gateway. Waiting holds neither a database
 * connection nor a slot.
 */
const RETRIEVAL_SLOT_WAIT_MS = 15_000

export async function withRetrievalSlot<T>(request: () => Promise<CloudResourceResult<T>>): Promise<CloudResourceResult<T>> {
  const started = Date.now()
  let attempt = 0
  for (;;) {
    const result = await request()
    if (result.ok || result.error?.code !== "rate_limited") return result
    const elapsed = Date.now() - started
    if (elapsed >= RETRIEVAL_SLOT_WAIT_MS) return result
    attempt += 1
    const backoff = Math.min(400, 60 * attempt) + Math.floor(Math.random() * 60)
    await new Promise((resolve) => setTimeout(resolve, Math.min(backoff, RETRIEVAL_SLOT_WAIT_MS - elapsed)))
  }
}
