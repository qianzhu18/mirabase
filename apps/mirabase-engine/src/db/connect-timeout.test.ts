import { createServer, type Server, type Socket } from "node:net"

import { afterEach, expect, test } from "vitest"

import { DEFAULT_CONNECT_TIMEOUT_MS, MIGRATION_URL_ENV, resolveMigrationPgConfig } from "./db-config.js"
import { connectPgClient } from "./db-pg.js"

// A direct connection needs a handshake limit: a peer that accepts TCP but never answers would make `connect()` hang
// forever.

let server: Server | undefined
const sockets: Socket[] = []

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.destroy()
  await new Promise<void>((resolve) => (server === undefined ? resolve() : server.close(() => resolve())))
  server = undefined
})

/** A fake database that accepts connections, reads bytes and never replies. */
async function silentEndpoint(): Promise<number> {
  server = createServer((socket) => {
    sockets.push(socket)
    socket.on("data", () => {})
  })
  await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  if (address === null || typeof address === "string") throw new Error("no port")
  return address.port
}

test("a direct connection fails within the configured limit when the peer never advances the handshake", async () => {
  const port = await silentEndpoint()
  const started = Date.now()
  await expect(connectPgClient({
    url: `postgres://u:p@127.0.0.1:${port}/db?sslmode=disable`,
    options: "",
    applicationName: "connect-timeout-test",
    connectTimeoutMs: 200,
  })).rejects.toThrow(/timeout/i)
  expect(Date.now() - started).toBeLessThan(5_000)
})

test("the migration connection config carries the handshake limit, tunable through the same variable", () => {
  const url = "postgres://mirabase:mirabase@127.0.0.1:54329/mirabase_test?sslmode=disable"
  expect(resolveMigrationPgConfig({ [MIGRATION_URL_ENV]: url }).connectTimeoutMs).toBe(DEFAULT_CONNECT_TIMEOUT_MS)
  expect(resolveMigrationPgConfig({ [MIGRATION_URL_ENV]: url, MIRABASE_DB_CONNECT_TIMEOUT_MS: "1500" }).connectTimeoutMs)
    .toBe(1_500)
})
