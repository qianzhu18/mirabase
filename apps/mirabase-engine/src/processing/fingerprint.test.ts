import { expect, test } from "vitest"

import { affectedRootStages, changedFingerprintComponents } from "./dependencies.js"
import { processingFingerprint, ReprocessRequestSchema } from "./fingerprint.js"
import { hashBytes } from "./lineage-hash.js"

const source = {
  bytesHash: hashBytes("same source bytes"),
  artifactHash: hashBytes("same source artifact"),
}

function fingerprint(value: unknown) {
  return processingFingerprint(ReprocessRequestSchema.parse(value), source, "embed-default")
}

test("is stable for identical inputs regardless of config key order", () => {
  // Given: semantically identical processor descriptors with different object order.
  const first = {
    idempotency_key: "first",
    normalize: {
      provider_id: "provider-a",
      model_id: "model-a",
      config: { temperature: 0, nested: { beta: 2, alpha: 1 } },
    },
  }
  const second = {
    idempotency_key: "second",
    normalize: {
      provider_id: "provider-a",
      model_id: "model-a",
      config: { nested: { alpha: 1, beta: 2 }, temperature: 0 },
    },
  }

  // When: both fingerprints are computed.
  const firstFingerprint = fingerprint(first)
  const secondFingerprint = fingerprint(second)

  // Then: idempotency identity and object insertion order do not affect the processing key.
  expect(firstFingerprint).toEqual(secondFingerprint)
})

test.each([
  ["source bytes", { bytesHash: hashBytes("changed"), artifactHash: source.artifactHash }],
  ["source artifact", { bytesHash: source.bytesHash, artifactHash: hashBytes("changed") }],
])("%s changes miss an otherwise identical cache key", (_label, changedSource) => {
  // Given: an unchanged processing request and one changed source dependency.
  const request = ReprocessRequestSchema.parse({ idempotency_key: "source-change" })
  const before = processingFingerprint(request, source, "embed-default")

  // When: the source dependency changes.
  const after = processingFingerprint(request, changedSource, "embed-default")

  // Then: the full cache key misses and normalization is affected.
  expect(after.cacheKey).not.toBe(before.cacheKey)
  expect(affectedRootStages(before.components, after.components)).toEqual(["parse"])
})

test.each([
  ["prompt", { normalize: { prompt: "revision-b" } }],
  ["schema", { normalize: { schema: "schema-b" } }],
  ["provider", { normalize: { provider_id: "provider-b" } }],
  ["model", { normalize: { model_id: "model-b" } }],
  ["config", { normalize: { config: { temperature: 0.2 } } }],
  ["correction", { correction: "correction-b" }],
  ["timezone", { timezone: "Europe/Zurich" }],
])("%s changes invalidate normalization and all downstream work", (_label, changed) => {
  // Given: the default processing fingerprint.
  const before = fingerprint({ idempotency_key: "before" })

  // When: one normalization dependency changes.
  const after = fingerprint({ idempotency_key: "after", ...changed })

  // Then: the cache misses at the parse root.
  expect(after.cacheKey).not.toBe(before.cacheKey)
  expect(affectedRootStages(before.components, after.components)).toEqual(["parse"])
})

test.each([
  ["prompt", { prompt: "index-prompt-b" }],
  ["schema", { schema: "index-schema-b" }],
  ["provider", { provider_id: "index-provider-b" }],
  ["model", { model_id: "embed-b" }],
  ["config", { config: { dimensions: 768 } }],
])("index %s changes affect index without rerunning normalization", (_label, index) => {
  // Given: a prior committed fingerprint.
  const before = fingerprint({ idempotency_key: "before" })

  // When: only one index dependency changes.
  const after = fingerprint({ idempotency_key: "after", index })

  // Then: only the index root is selected.
  expect(affectedRootStages(before.components, after.components)).toEqual(["index"])
  expect(changedFingerprintComponents(before.components, after.components)).toHaveLength(1)
})

test("the default parser version moved past 1, so a reprocess re-parses instead of reusing a pre-fix cache", () => {
  // Given: a fingerprint committed before the block-wrapping-link fix (default parser version "1").
  const beforeFix = fingerprint({ idempotency_key: "before-fix", normalize: { provider_version: "1" } })

  // When: a reprocess runs with the defaults after the fix.
  const afterFix = fingerprint({ idempotency_key: "after-fix" })

  // Then: the default is version 2, the old cache key misses, and parse is the root stage.
  expect(afterFix).toEqual(fingerprint({ idempotency_key: "explicit", normalize: { provider_version: "2" } }))
  expect(afterFix.cacheKey).not.toBe(beforeFix.cacheKey)
  expect(changedFingerprintComponents(beforeFix.components, afterFix.components)).toEqual(["normalize_provider"])
  expect(affectedRootStages(beforeFix.components, afterFix.components)).toEqual(["parse"])
})
