import { Agent, createServer, request, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { afterEach, describe, expect, test } from "vitest"

import { createHttpDrain, resolveHttpDrainMs, shutdownDrainStep } from "./http-drain.js"

let server: Server | undefined

afterEach(async () => {
  server?.closeAllConnections()
  await new Promise<void>((resolve) => { if (server?.listening === true) server.close(() => resolve()); else resolve() })
  server = undefined
})

async function listen(handler: Parameters<typeof createServer>[1]): Promise<number> {
  server = createServer(handler)
  await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve))
  return (server.address() as AddressInfo).port
}

function get(port: number, agent: Agent | false = false): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path: "/", agent }, (res) => {
      let body = ""
      res.on("data", (chunk: Buffer) => { body += chunk.toString() })
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }))
    })
    req.on("error", reject)
    req.end()
  })
}

test("defaults to 0 and accepts integers from 0 to 600; anything else throws", () => {
  expect(resolveHttpDrainMs({})).toBe(0)
  expect(resolveHttpDrainMs({ MIRABASE_HTTP_DRAIN_SECONDS: "25" })).toBe(25_000)
  expect(() => resolveHttpDrainMs({ MIRABASE_HTTP_DRAIN_SECONDS: "601" })).toThrow(/MIRABASE_HTTP_DRAIN_SECONDS/u)
  expect(() => resolveHttpDrainMs({ MIRABASE_HTTP_DRAIN_SECONDS: "1.5" })).toThrow(/MIRABASE_HTTP_DRAIN_SECONDS/u)
})

test("drains only after in-flight requests finish, reports draining meanwhile and accepts no new connections afterwards", async () => {
  let finish = (): void => undefined
  let started = false
  const port = await listen((_req, res) => {
    started = true
    finish = () => res.end("done")
  })
  const drain = createHttpDrain()
  const inflight = get(port)
  await expect.poll(() => started).toBe(true)
  expect(drain.draining()).toBe(false)
  const drained = drain.drain(server, 5000)
  expect(drain.draining()).toBe(true)
  await new Promise((resolve) => setTimeout(resolve, 50))
  finish()
  expect(await inflight).toEqual({ status: 200, body: "done" })
  expect(await drained).toBe("drained")
  await expect(get(port)).rejects.toThrow()
})

test("closes a keep-alive connection once its in-flight request is answered, without waiting for the budget", async () => {
  let started = false
  let finish = (): void => undefined
  const port = await listen((_req, res) => {
    started = true
    finish = () => res.end("done")
  })
  const agent = new Agent({ keepAlive: true })
  try {
    const inflight = get(port, agent)
    await expect.poll(() => started).toBe(true)
    const begun = performance.now()
    const drained = createHttpDrain().drain(server, 10_000)
    setTimeout(() => finish(), 50)
    expect(await inflight).toEqual({ status: 200, body: "done" })
    expect(await drained).toBe("drained")
    expect(performance.now() - begun).toBeLessThan(2_000)
  } finally {
    agent.destroy()
  }
})

test("drops the remaining connections and reports timed_out when the budget ends", async () => {
  const port = await listen(() => { /* never answers */ })
  const drain = createHttpDrain()
  const inflight = get(port).catch((error: unknown) => error)
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(await drain.drain(server, 100)).toBe("timed_out")
  expect(await inflight).toBeInstanceOf(Error)
})

test("stops waiting when the signal aborts", async () => {
  const port = await listen(() => { /* never answers */ })
  const drain = createHttpDrain()
  void get(port).catch(() => undefined)
  await new Promise((resolve) => setTimeout(resolve, 50))
  const abort = new AbortController()
  const drained = drain.drain(server, 60_000, abort.signal)
  abort.abort()
  expect(await drained).toBe("aborted")
})


describe("the default 0 keeps the wiring without HTTP drain", () => {
  test("drain(…, 0) touches nothing: in-flight requests finish, readiness stays up and new connections are accepted", async () => {
    let finish = (): void => undefined
    let started = false
    const port = await listen((_req, res) => {
      started = true
      finish = () => res.end("done")
    })
    const drain = createHttpDrain()
    const inflight = get(port)
    await expect.poll(() => started).toBe(true)
    expect(await drain.drain(server, 0)).toBe("drained")
    expect(drain.draining()).toBe(false)
    await new Promise((resolve) => setTimeout(resolve, 50))
    finish()
    expect(await inflight).toEqual({ status: 200, body: "done" })
    started = false
    const next = get(port)
    await expect.poll(() => started).toBe(true)
    finish()
    expect(await next).toEqual({ status: 200, body: "done" })
  })

  test("with 0 the shutdown drain step is the worker step alone, or absent without a worker", async () => {
    const httpDrain = createHttpDrain()
    const closes: string[] = []
    const fakeServer = { close: () => { closes.push("close") }, closeAllConnections: () => { closes.push("all") } }
    const workerDrain = async (): Promise<string> => "worker"
    expect(shutdownDrainStep({ httpDrain, httpDrainMs: 0, server: fakeServer, workerDrain })).toBe(workerDrain)
    expect(shutdownDrainStep({ httpDrain, httpDrainMs: 0, server: fakeServer, workerDrain: undefined })).toBeUndefined()
    expect(closes).toEqual([])
    expect(httpDrain.draining()).toBe(false)
  })

  test("with a value above 0 HTTP and workers drain together", async () => {
    const httpDrain = createHttpDrain()
    const calls: string[] = []
    const fakeServer = { close: (callback?: () => void) => { calls.push("close"); callback?.() } }
    const step = shutdownDrainStep({ httpDrain, httpDrainMs: 1000, server: fakeServer, workerDrain: async () => { calls.push("worker") } })
    expect(step).toBeDefined()
    await step?.(new AbortController().signal)
    expect([...calls].sort()).toEqual(["close", "worker"])
    expect(httpDrain.draining()).toBe(true)
  })
})
