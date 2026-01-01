import { expect, test } from "vitest"

import { runBeforeRetrievalDeadline } from "./retrieval-deadline.js"

test("observes cancellation triggered synchronously while work starts", async () => {
  // Given: work aborts the request in the small window before the race listener exists.
  const request = new AbortController()
  let finishWork = (): void => undefined
  const pending = new Promise<void>((resolve) => {
    finishWork = resolve
  })
  let detached: Promise<void> | undefined

  // When: the deadline helper starts that work.
  const result = runBeforeRetrievalDeadline({
    deadlineAtMs: Date.now() + 5_000,
    work() {
      request.abort(new Error("request cancelled"))
      return pending
    },
    signal: request.signal,
    onDetached(settled) {
      detached = settled
    },
  })

  // Then: cancellation is immediate and the unfinished work remains tracked.
  await expect(result).rejects.toThrow("request cancelled")
  expect(detached).toBeDefined()
  finishWork()
  await detached
})
