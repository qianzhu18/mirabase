import { expect, test } from "vitest"

import { CRASH_EXIT_DEADLINE_MS, createProcessShutdown } from "./process-shutdown.js"

const DRAIN_WINDOW_MS = 60_000

function harness() {
  const events: string[] = []
  let harnessShutdown: ((cause: "signal" | "crash") => void) | undefined
  const exited = new Promise<number>((resolve) => {
    const shutdown = createProcessShutdown({
      // Like `worker.drain`: waits for the window unless the signal cuts it short.
      drain: (signal) => new Promise<void>((done) => {
        events.push("drain")
        const timer = setTimeout(() => { events.push("drain:window"); done() }, DRAIN_WINDOW_MS)
        const cut = () => { clearTimeout(timer); events.push("drain:cut"); done() }
        if (signal.aborted) cut()
        else signal.addEventListener("abort", cut, { once: true })
      }),
      close: async () => { events.push("close") },
      exit: (code) => { events.push(`exit:${String(code)}`); resolve(code) },
    })
    harnessShutdown = shutdown
  })
  return { events, exited, shutdown: (cause: "signal" | "crash") => harnessShutdown?.(cause) }
}

test("a crash does not wait out the drain window: in-flight work is handed back at once and the exit code is 1", async () => {
  const { events, exited, shutdown } = harness()
  const started = Date.now()
  shutdown("crash")
  expect(await exited).toBe(1)
  expect(Date.now() - started).toBeLessThan(5_000)
  expect(events).toEqual(["drain", "drain:cut", "close", "exit:1"])
})

test("a crash during a signal's drain cuts it short and exits 1", async () => {
  const { events, exited, shutdown } = harness()
  shutdown("signal")
  await new Promise((resolve) => setTimeout(resolve, 10))
  shutdown("crash")
  expect(await exited).toBe(1)
  expect(events).toEqual(["drain", "drain:cut", "close", "exit:1"])
})

test("a signal drains for the whole window, then closes and exits 0; a second signal cuts the drain", async () => {
  const { events, exited, shutdown } = harness()
  shutdown("signal")
  await new Promise((resolve) => setTimeout(resolve, 10))
  expect(events).toEqual(["drain"])
  shutdown("signal")
  expect(await exited).toBe(0)
  expect(events).toEqual(["drain", "drain:cut", "close", "exit:0"])
})

test("without a worker, a crash closes and exits 1", async () => {
  const codes: number[] = []
  await new Promise<void>((resolve) => {
    createProcessShutdown({ close: async () => {}, exit: (code) => { codes.push(code); resolve() } })("crash")
  })
  expect(codes).toEqual([1])
})

/** A process whose drain or close never settles, depending on `stuck`. */
function stalled(stuck: "drain" | "close", crashDeadlineMs = 60) {
  const events: string[] = []
  const exits: number[] = []
  let exitedAt = 0
  const never = new Promise<void>(() => {})
  let resolveExit: () => void = () => {}
  const exited = new Promise<void>((resolve) => { resolveExit = resolve })
  const shutdown = createProcessShutdown({
    drain: async (signal) => {
      events.push(signal.aborted ? "drain:cut" : "drain")
      if (stuck === "drain") await never
    },
    close: async () => {
      events.push("close")
      if (stuck === "close") await never
    },
    exit: (code) => { exits.push(code); exitedAt = Date.now(); resolveExit() },
    crashDeadlineMs,
  })
  return { events, exits, exited, shutdown, exitedAt: () => exitedAt }
}

test.each(["drain", "close"] as const)("a crash whose %s never finishes still exits 1 when the crash deadline passes", async (stuck) => {
  const { events, exits, exited, shutdown, exitedAt } = stalled(stuck)
  const started = Date.now()
  shutdown("crash")
  await exited
  expect(exits).toEqual([1])
  expect(exitedAt() - started).toBeGreaterThanOrEqual(50)
  expect(exitedAt() - started).toBeLessThan(2_000)
  expect(events).toEqual(stuck === "drain" ? ["drain:cut"] : ["drain:cut", "close"])
})

test("a crash during a signal's drain that cannot hand work back exits 1 at the deadline, counted from the crash", async () => {
  const { exits, exited, shutdown, exitedAt } = stalled("drain")
  shutdown("signal")
  await new Promise((resolve) => setTimeout(resolve, 100))
  expect(exits).toEqual([])
  const crashedAt = Date.now()
  shutdown("crash")
  shutdown("crash")
  await exited
  expect(exits).toEqual([1])
  expect(exitedAt() - crashedAt).toBeGreaterThanOrEqual(50)
})

test("the deadline only ends a crash: a signal waits for its drain, and a crash that finishes in time exits once", async () => {
  const waiting = stalled("drain", 30)
  waiting.shutdown("signal")
  await new Promise((resolve) => setTimeout(resolve, 150))
  expect(waiting.exits).toEqual([])
  const exits: number[] = []
  createProcessShutdown({ close: async () => {}, exit: (code) => { exits.push(code) }, crashDeadlineMs: 30 })("crash")
  await new Promise((resolve) => setTimeout(resolve, 150))
  expect(exits).toEqual([1])
  // The default deadline is longer than the 3 s close budget but stays in seconds, not minutes like the drain window.
  expect(CRASH_EXIT_DEADLINE_MS).toBeGreaterThan(3_000)
  expect(CRASH_EXIT_DEADLINE_MS).toBeLessThanOrEqual(10_000)
})
