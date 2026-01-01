import { resolveEmbeddingDimension } from "../../adapters/embedding.js"
import { developerApiEnabled } from "../../developer-api/config.js"
import type { QdrantTransport } from "./transport.js"
import { createQdrantTransport } from "./transport.js"

type EnvMap = Record<string, string | undefined>

export type QdrantConfig = {
  readonly baseUrl: string
  readonly apiKey: string | undefined
  readonly collection: string
  readonly centroidCollection: string
}

/**
 * Default collection name.
 *
 * The collection name is the only isolation namespace of this backend; the tenant is just a payload field inside it.
 * Two deployments that share one Qdrant and both use the default name share the same points: `ensureQdrantCollection`
 * verifies only dimension and distance and cannot tell whether it created the collection. Candidates would leak across
 * deployments, and each side's reconciliation would delete the other's points as orphans. Deployments that share a
 * Qdrant must each set a different `MIRABASE_QDRANT_COLLECTION`.
 */
const DEFAULT_COLLECTION = "mirabase_projection"

/**
 * Default name of the entry centroid collection. The same isolation rule applies: deployments that share a Qdrant must
 * each set a different `MIRABASE_QDRANT_CENTROID_COLLECTION`, or supersede detection would match entries of another
 * deployment.
 */
const DEFAULT_CENTROID_COLLECTION = "mirabase_projection_centroid"

// Clear text is normal on loopback for local development and tests, and nowhere else.
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"])

function isLoopback(url: URL): boolean {
  return LOOPBACK_HOSTS.has(url.hostname)
}

/**
 * Resolves the Qdrant connection configuration. Missing settings are named in the error, so failures happen at
 * deployment and not on the first document.
 *
 * `MIRABASE_QDRANT_URL` is required and has no default: a guessed `http://localhost:6333` would make every projection
 * job fail with an error that points at the network instead of the configuration.
 *
 * Non-loopback addresses must use https. Projection points carry vectors derived from user content, sparse term
 * frequencies and every filter dimension. Authentication is not enforced here, because a private deployment may put a
 * gateway or mTLS in front.
 *
 * In production mode (`NODE_ENV=production`) the api key and both collection names must be set explicitly. The
 * collection name is the only isolation namespace, and falling back to the default could share points with another
 * deployment. Development and tests keep the defaults.
 */
export function resolveQdrantConfig(env: EnvMap): QdrantConfig {
  const raw = env["MIRABASE_QDRANT_URL"]?.trim()
  if (raw === undefined || raw === "") {
    throw new Error("Qdrant is selected but MIRABASE_QDRANT_URL is not set (for example https://xxx.cloud.qdrant.io:6333)")
  }
  let url: URL
  try {
    url = new URL(raw)
  } catch (error) {
    throw new Error(`MIRABASE_QDRANT_URL=${raw} is not a valid URL`, { cause: error })
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error(`MIRABASE_QDRANT_URL=${raw}: the protocol must be http or https`)
  }
  if (url.protocol === "http:" && !isLoopback(url)) {
    throw new Error(
      `MIRABASE_QDRANT_URL=${raw} is a non-loopback address over http: projection points would leave the host in plaintext with vectors, term frequencies and every filter field. Use https`,
    )
  }

  const apiKey = configured(env, "MIRABASE_QDRANT_API_KEY")
  const collection = configured(env, "MIRABASE_QDRANT_COLLECTION")
  const centroidCollection = configured(env, "MIRABASE_QDRANT_CENTROID_COLLECTION")
  if (env["NODE_ENV"]?.trim() === "production") {
    const missing = [
      ...(apiKey === undefined ? ["MIRABASE_QDRANT_API_KEY"] : []),
      ...(collection === undefined ? ["MIRABASE_QDRANT_COLLECTION"] : []),
      ...(centroidCollection === undefined ? ["MIRABASE_QDRANT_CENTROID_COLLECTION"] : []),
    ]
    if (missing.length > 0) {
      throw new Error(
        `production mode (NODE_ENV=production) selects Qdrant but ${missing.join(", ")} is not set: ` +
          "a production deployment must set the key and both collection names explicitly; there is no fallback to the default collection",
      )
    }
  }
  return {
    baseUrl: raw,
    apiKey,
    collection: collection ?? DEFAULT_COLLECTION,
    centroidCollection: centroidCollection ?? DEFAULT_CENTROID_COLLECTION,
  }
}

function configured(env: EnvMap, key: string): string | undefined {
  const value = env[key]?.trim()
  return value === undefined || value === "" ? undefined : value
}

/**
 * The Qdrant handles shared within a process: the write and read paths use the same transport and collection names.
 *
 * Construction is synchronous and does no network I/O, so startup does not depend on Qdrant being reachable. The
 * configuration is validated here, so a mistake fails at startup.
 */
export type QdrantRuntime = {
  readonly transport: QdrantTransport
  readonly collection: string
  readonly centroidCollection: string
  /** Developer API filter fields need payload indexes; App collections do not get them. */
  readonly developerFilters: boolean
  /** Vector dimensions (`MIRABASE_EMBED_DIM`), used to create a collection and to verify an existing one. */
  readonly dimensions: number
}

export function createQdrantRuntime(env: EnvMap): QdrantRuntime {
  const config = resolveQdrantConfig(env)
  return {
    transport: createQdrantTransport({ baseUrl: config.baseUrl, apiKey: config.apiKey }),
    collection: config.collection,
    centroidCollection: config.centroidCollection,
    developerFilters: developerApiEnabled(env),
    dimensions: resolveEmbeddingDimension(env),
  }
}
