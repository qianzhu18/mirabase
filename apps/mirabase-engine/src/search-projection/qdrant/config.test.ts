import { expect, test } from "vitest"

import { createQdrantRuntime, resolveQdrantConfig } from "./config.js"

test("a missing URL is named in the error instead of defaulting to localhost", () => {
  expect(() => resolveQdrantConfig({})).toThrow(/MIRABASE_QDRANT_URL/)
  expect(() => resolveQdrantConfig({ MIRABASE_QDRANT_URL: "   " })).toThrow(/MIRABASE_QDRANT_URL/)
})

test("plain http is rejected for non-loopback addresses and allowed for loopback", () => {
  expect(() => resolveQdrantConfig({ MIRABASE_QDRANT_URL: "http://vector.example.com:6333" }))
    .toThrow(/is a non-loopback address over http/)
  expect(resolveQdrantConfig({ MIRABASE_QDRANT_URL: "http://127.0.0.1:6333" }).baseUrl)
    .toBe("http://127.0.0.1:6333")
  expect(resolveQdrantConfig({ MIRABASE_QDRANT_URL: "http://localhost:6333" }).baseUrl)
    .toBe("http://localhost:6333")
  expect(resolveQdrantConfig({ MIRABASE_QDRANT_URL: "https://vector.example.com:6333" }).baseUrl)
    .toBe("https://vector.example.com:6333")
})

test("an invalid URL or a wrong protocol is rejected", () => {
  expect(() => resolveQdrantConfig({ MIRABASE_QDRANT_URL: "vector.example.com" })).toThrow(/is not a valid URL/)
  expect(() => resolveQdrantConfig({ MIRABASE_QDRANT_URL: "grpc://vector.example.com:6334" }))
    .toThrow(/the protocol must be http or https/)
})

test("collection name and api key are trimmed and have defaults, and an empty string counts as unset", () => {
  const bare = resolveQdrantConfig({ MIRABASE_QDRANT_URL: "http://127.0.0.1:6333" })
  expect(bare.collection).toBe("mirabase_projection")
  expect(bare.apiKey).toBeUndefined()

  const configured = resolveQdrantConfig({
    MIRABASE_QDRANT_URL: "http://127.0.0.1:6333",
    MIRABASE_QDRANT_API_KEY: "  secret  ",
    MIRABASE_QDRANT_COLLECTION: " tenant_points ",
  })
  expect(configured.apiKey).toBe("secret")
  expect(configured.collection).toBe("tenant_points")

  const blanked = resolveQdrantConfig({
    MIRABASE_QDRANT_URL: "http://127.0.0.1:6333",
    MIRABASE_QDRANT_API_KEY: "   ",
    MIRABASE_QDRANT_COLLECTION: "",
  })
  expect(blanked.apiKey).toBeUndefined()
  expect(blanked.collection).toBe("mirabase_projection")
})

test("the centroid collection name has its own default and trimming, independent of the chunk collection", () => {
  // Each collection has its own environment variable: setting only `MIRABASE_QDRANT_COLLECTION` must leave the centroid
  // collection on its own default.
  const bare = resolveQdrantConfig({ MIRABASE_QDRANT_URL: "http://127.0.0.1:6333" })
  expect(bare.centroidCollection).toBe("mirabase_projection_centroid")

  const configured = resolveQdrantConfig({
    MIRABASE_QDRANT_URL: "http://127.0.0.1:6333",
    MIRABASE_QDRANT_COLLECTION: "tenant_points",
    MIRABASE_QDRANT_CENTROID_COLLECTION: " tenant_centroids ",
  })
  expect(configured.collection).toBe("tenant_points")
  expect(configured.centroidCollection).toBe("tenant_centroids")

  const blanked = resolveQdrantConfig({
    MIRABASE_QDRANT_URL: "http://127.0.0.1:6333",
    MIRABASE_QDRANT_CENTROID_COLLECTION: "",
  })
  expect(blanked.centroidCollection).toBe("mirabase_projection_centroid")
})

// The collection name is the only isolation namespace of this backend (see config.ts). Production mode
// (`NODE_ENV=production`) requires the collection names and the api key; development and tests keep the defaults.
const PRODUCTION = { NODE_ENV: "production", MIRABASE_QDRANT_URL: "https://vector.example.com:6333" }
const COMPLETE = {
  ...PRODUCTION,
  MIRABASE_QDRANT_API_KEY: "qdrant-key",
  MIRABASE_QDRANT_COLLECTION: "prod_points",
  MIRABASE_QDRANT_CENTROID_COLLECTION: "prod_centroids",
}

test("production mode uses the configured values when all are set", () => {
  expect(resolveQdrantConfig(COMPLETE)).toEqual({
    baseUrl: "https://vector.example.com:6333",
    apiKey: "qdrant-key",
    collection: "prod_points",
    centroidCollection: "prod_centroids",
  })
})

test("production mode refuses to start without an api key", () => {
  expect(() => resolveQdrantConfig({ ...COMPLETE, MIRABASE_QDRANT_API_KEY: undefined })).toThrow(/MIRABASE_QDRANT_API_KEY/)
  expect(() => resolveQdrantConfig({ ...COMPLETE, MIRABASE_QDRANT_API_KEY: "  " })).toThrow(/MIRABASE_QDRANT_API_KEY/)
})

test("production mode requires both collection names and does not fall back to the defaults", () => {
  expect(() => resolveQdrantConfig({ ...COMPLETE, MIRABASE_QDRANT_COLLECTION: undefined }))
    .toThrow(/MIRABASE_QDRANT_COLLECTION/)
  expect(() => resolveQdrantConfig({ ...COMPLETE, MIRABASE_QDRANT_CENTROID_COLLECTION: "" }))
    .toThrow(/MIRABASE_QDRANT_CENTROID_COLLECTION/)
  let message = ""
  try {
    resolveQdrantConfig(PRODUCTION)
  } catch (error) {
    message = error instanceof Error ? error.message : String(error)
  }
  expect(message).toContain("MIRABASE_QDRANT_API_KEY")
  expect(message).toContain("MIRABASE_QDRANT_COLLECTION")
  expect(message).toContain("MIRABASE_QDRANT_CENTROID_COLLECTION")
})

test("createQdrantRuntime applies the same production checks", () => {
  expect(() => createQdrantRuntime(PRODUCTION)).toThrow(/MIRABASE_QDRANT_COLLECTION/)
  expect(createQdrantRuntime(COMPLETE).collection).toBe("prod_points")
})

test("development and test modes keep the default collection names and allow an empty key", () => {
  for (const nodeEnv of [undefined, "", "test", "development"]) {
    const config = resolveQdrantConfig({ NODE_ENV: nodeEnv, MIRABASE_QDRANT_URL: "http://127.0.0.1:6333" })
    expect(config.apiKey).toBeUndefined()
    expect(config.collection).toBe("mirabase_projection")
    expect(config.centroidCollection).toBe("mirabase_projection_centroid")
  }
})
