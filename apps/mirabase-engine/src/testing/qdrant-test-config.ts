import { createQdrantTransport } from "../search-projection/qdrant/transport.js"
import type { QdrantTransport } from "../search-projection/qdrant/transport.js"

/**
 * Test infrastructure for a real Qdrant instance.
 *
 * This directory is test-only: `tsconfig.json` excludes `src/testing/**` from the production build.
 *
 * The adapter is tested against a real instance because its value lies in wire-protocol details that a hand-written
 * simulator would only assume: whether `is_empty` matches an explicit null, what `must_not: [{has_id: []}]` degenerates
 * to, 409 on creating an existing collection, 422 on `limit: 0`.
 */

/**
 * Address of the test instance. Defaults to the port in `docker-compose.test.yml`, deliberately not 6333, where another
 * Qdrant on the host may be running.
 */
export const TEST_QDRANT_URL =
  process.env["MIRABASE_TEST_QDRANT_URL"]?.trim() || "http://127.0.0.1:63339"

const START_COMMAND =
  "  docker compose -f docker-compose.test.yml -p mirabase-test up -d\n"
  + "Set MIRABASE_TEST_QDRANT_URL for another address. There is no fallback to a simulator: a pass against one would prove nothing."

/**
 * Fails immediately when the instance is unreachable. Skipping silently would report unverified code as passing.
 */
export async function requireTestQdrant(): Promise<QdrantTransport> {
  const transport = createQdrantTransport({ baseUrl: TEST_QDRANT_URL, apiKey: undefined })
  let ready = false
  let lastError: unknown
  for (let attempt = 0; attempt < 30 && !ready; attempt += 1) {
    try {
      const response = await transport.send({ method: "GET", path: "/readyz" })
      ready = response.status >= 200 && response.status < 300
    } catch (error) {
      lastError = error
    }
    if (!ready) await new Promise((resolve) => setTimeout(resolve, 200))
  }
  if (!ready) {
    throw new Error(`cannot reach the test Qdrant (${TEST_QDRANT_URL}); start it first:\n${START_COMMAND}`, {
      cause: lastError,
    })
  }
  return transport
}

/**
 * Returns a collection name for one suite.
 *
 * All suites share one instance and are isolated by name. The random suffix keeps a suite from seeing points left by an
 * earlier run or by another process on the same machine.
 */
export function testCollectionName(suite: string): string {
  const suffix = Math.random().toString(36).slice(2, 10)
  return `mbt_${suite}_${suffix}`
}

export async function dropTestCollection(transport: QdrantTransport, collection: string): Promise<void> {
  await transport.send({ method: "DELETE", path: `/collections/${encodeURIComponent(collection)}` })
}
