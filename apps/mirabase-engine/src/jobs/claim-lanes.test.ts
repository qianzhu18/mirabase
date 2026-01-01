import { expect, test } from "vitest"

import { runClaimLanes } from "./claim-lanes.js"

function deferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

test("a slow job occupies only its own lane", async () => {
  const queue = ["slow", "a", "b", "c"]
  const slow = deferred()
  const finished: string[] = []
  const round = runClaimLanes({
    concurrency: 2,
    idlePollMs: 5,
    claim: async () => queue.shift(),
    run: async (item) => {
      if (item === "slow") await slow.promise
      finished.push(item)
    },
  })
  await expect.poll(() => finished).toEqual(["a", "b", "c"])
  slow.resolve()
  expect(await round).toBe(4)
  expect(finished).toEqual(["a", "b", "c", "slow"])
})

test("an idle lane takes work that arrives while another lane is busy", async () => {
  const queue = ["slow"]
  const slow = deferred()
  const finished: string[] = []
  const round = runClaimLanes({
    concurrency: 2,
    idlePollMs: 5,
    claim: async () => queue.shift(),
    run: async (item) => {
      if (item === "slow") await slow.promise
      finished.push(item)
    },
  })
  await new Promise((resolve) => setTimeout(resolve, 20))
  queue.push("late")
  await expect.poll(() => finished).toEqual(["late"])
  slow.resolve()
  expect(await round).toBe(2)
})

test("lanes claiming at the same time do not exceed the available slots", async () => {
  let handed = 0
  const ran = await runClaimLanes({
    concurrency: 4,
    budget: 3,
    idlePollMs: 5,
    claim: async () => {
      await Promise.resolve()
      handed += 1
      return handed
    },
    run: async () => {},
  })
  expect(ran).toBe(3)
  expect(handed).toBe(3)
})

test("no lane stays when there is no work, and a lane's error is thrown after the others finish", async () => {
  expect(await runClaimLanes({ concurrency: 3, claim: async () => undefined, run: async () => {} })).toBe(0)

  const queue = ["bad", "good"]
  const good = deferred()
  let goodDone = false
  const round = runClaimLanes({
    concurrency: 2,
    idlePollMs: 5,
    claim: async () => queue.shift(),
    run: async (item) => {
      if (item === "bad") throw new Error("boom")
      await good.promise
      goodDone = true
    },
  })
  let settled = false
  void round.catch(() => {}).finally(() => {
    settled = true
  })
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(settled).toBe(false)
  good.resolve()
  await expect(round).rejects.toThrow("boom")
  expect(goodDone).toBe(true)
})

test("an abort signal stops idle lanes at once", async () => {
  const controller = new AbortController()
  const slow = deferred()
  const queue = ["slow"]
  const round = runClaimLanes({
    concurrency: 2,
    idlePollMs: 60_000,
    signal: controller.signal,
    claim: async () => queue.shift(),
    run: async () => slow.promise,
  })
  await new Promise((resolve) => setTimeout(resolve, 10))
  controller.abort()
  slow.resolve()
  expect(await round).toBe(1)
})

test("three or more lanes finish the round without waking each other for empty claims", async () => {
  let claims = 0
  const ran = await runClaimLanes({
    concurrency: 4,
    idlePollMs: 60_000,
    claim: async () => {
      claims += 1
      await new Promise((resolve) => setTimeout(resolve, claims * 3))
      return undefined
    },
    run: async () => {},
  })
  expect(ran).toBe(0)
  expect(claims).toBe(4)
})

test("an already aborted signal skips the idle wait", async () => {
  const controller = new AbortController()
  const slow = deferred()
  const queue = ["slow"]
  const started = Date.now()
  const round = runClaimLanes({
    concurrency: 2,
    idlePollMs: 60_000,
    signal: controller.signal,
    claim: async () => {
      const item = queue.shift()
      if (item === undefined) controller.abort()
      return item
    },
    run: async () => slow.promise,
  })
  await new Promise((resolve) => setTimeout(resolve, 10))
  slow.resolve()
  expect(await round).toBe(1)
  expect(Date.now() - started).toBeLessThan(5_000)
})
