import { expect, test } from "vitest"

import { KNOWLEDGE_APPEND_AUTHORIZATION } from "../authority/tier-policy.js"
import { creationFingerprint, inputHash } from "./entry-create.js"
import type { CaptureInput } from "./entry-version.js"

const URL_INPUT = {
  kind: "url",
  url: "https://example.test/article",
  html: "<article>Original source</article>",
  fallback_text: "Original source",
  cover_blob_ref: "blob-cover",
} as const

function operation(input: CaptureInput) {
  return {
    request: {
      input,
      source: { source_type: "web", collection_id: "space-1", tier: "knowledge" as const },
      options: { dedupe: false },
      idempotency_key: "retry-1",
    },
    metadata: { title: "Original title", operation: "create" as const },
    authorization: KNOWLEDGE_APPEND_AUTHORIZATION,
  }
}

// SHA-256 vectors recorded from the earlier implementation. They pin the legacy bytes and key order; do not generate
// the expected values with the algorithm under test.
const LEGACY_VECTORS = [
  {
    name: "URL with HTML",
    input: URL_INPUT,
    hash: "824ae74c8fc48d3100bf5b264ae4f08ceb5c56a0cb8c7d94955290dba44c406d",
    fingerprint: "42d1981f37c4879b40bae4c7a6f4a5693de4cc957e2ad6a0370c6b59715d8cfb",
    withoutMetadata: "d55e34b0fe2fc314e115e78807f3b7150cf3990cdc9c3c2ae827def8f5669ea0",
  },
  {
    name: "URL without HTML",
    input: { kind: "url", url: URL_INPUT.url },
    hash: "054fee25332d4a946903d14ffc722550156ed62ad4904808a472830eb2ab7886",
    fingerprint: "021036035b96ec7a15c15e45c12b7b430aaef2517bf3c4c9e1530657c23a6ff5",
    withoutMetadata: "fe901cf4d8be3254d9d1724ac76cf18a39ffe0d5822b46653d0afb16b8603433",
  },
  {
    name: "URL with a different property order",
    input: { html: URL_INPUT.html, url: URL_INPUT.url, kind: "url", fallback_text: URL_INPUT.fallback_text, cover_blob_ref: URL_INPUT.cover_blob_ref },
    hash: "6fe06b5b14bcfe650d637f92d7f10524645e589371e23382844ede61e572a175",
    fingerprint: "bc25de4630a6debb9edc76480588378946a5a1ccc24e03f5104b95e6f81e47f1",
    withoutMetadata: "3e340e3f74e5c804146eafd3bba23bcb5b0151ea2a7fc310556bc0745b32d726",
  },
  {
    name: "plain content",
    input: { kind: "content", content: "Original source" },
    hash: "f3fe15cb06281d81731e8f57556d79d789bd90b85070cac9c9fcebbaed51c03c",
    fingerprint: "26233e996b991d161b00677b8d01db1649aaa5552b69a3e8381286ec27c8e10a",
    withoutMetadata: "d173356c21faed67a2a1238472635baf42c4d42838643460d322e8a8e9ce1043",
  },
  {
    name: "record with a user-owned snapshot_html field",
    input: { kind: "record", fields: { snapshot_html: "User record data", title: "Original source" } },
    hash: "adead4f718f2f87fc2766135218b0bdd8f3fb394bba177743a90f40dc5ce3925",
    fingerprint: "0085106607fa9ac8d6301241ddf35c463a48df031807d495ae81f9760c16ed03",
    withoutMetadata: "6f9c06f960346eeb94275f63b2708210f6402c642cffb2ba232929702aa86393",
  },
] satisfies readonly { name: string; input: CaptureInput; hash: string; fingerprint: string; withoutMetadata: string }[]

test.each(LEGACY_VECTORS)("inputHash preserves the stored hash without snapshot_html: $name", ({ input, hash }) => {
  expect(inputHash(input)).toBe(hash)
})

test.each(LEGACY_VECTORS)("creationFingerprint preserves the stored hash without snapshot_html: $name", ({ input, fingerprint }) => {
  expect(creationFingerprint(operation(input))).toBe(fingerprint)
})

test.each(LEGACY_VECTORS)("creationFingerprint preserves absent metadata: $name", ({ input, withoutMetadata }) => {
  const { metadata: _metadata, ...without } = operation(input)
  expect(creationFingerprint(without)).toBe(withoutMetadata)
})

const SNAPSHOTS = ["<p>Original styled copy</p>", "<p style=\"color:blue\">Rebuilt copy</p>"] as const

test.each(SNAPSHOTS)("inputHash ignores a styled copy before or after the source keys (case %#)", (snapshot_html) => {
  for (const { input, hash } of LEGACY_VECTORS) {
    if (input.kind !== "url") continue
    expect(inputHash({ ...input, snapshot_html })).toBe(hash)
    expect(inputHash({ snapshot_html, ...input })).toBe(hash)
  }
})

test.each(SNAPSHOTS)("creationFingerprint ignores a styled copy before or after the source keys (case %#)", (snapshot_html) => {
  for (const { input, fingerprint } of LEGACY_VECTORS) {
    if (input.kind !== "url") continue
    expect(creationFingerprint(operation({ ...input, snapshot_html }))).toBe(fingerprint)
    expect(creationFingerprint(operation({ snapshot_html, ...input }))).toBe(fingerprint)
  }
})

test("hashing preserves the original input and request for snapshot storage", () => {
  const input = Object.freeze({ ...URL_INPUT, snapshot_html: SNAPSHOTS[0] })
  const original = operation(input)
  Object.freeze(original.request)
  inputHash(input)
  creationFingerprint(original)
  expect(original.request.input).toBe(input)
  expect(input.snapshot_html).toBe(SNAPSHOTS[0])
})

test.each([
  { html: "<article>Changed source</article>" },
  { url: "https://example.test/other" },
  { fallback_text: "Changed fallback" },
  { cover_blob_ref: "blob-other-cover" },
])("source changes still affect both identities (case %#)", (change) => {
  const input = { ...URL_INPUT, ...change }
  expect(inputHash(input)).not.toBe(inputHash(URL_INPUT))
  expect(creationFingerprint(operation(input))).not.toBe(creationFingerprint(operation(URL_INPUT)))
})

test("write metadata and idempotency keys still affect creationFingerprint", () => {
  const original = operation(URL_INPUT)
  const fingerprint = creationFingerprint(original)
  expect(creationFingerprint({ ...original, metadata: { ...original.metadata, title: "Changed title" } })).not.toBe(fingerprint)
  expect(creationFingerprint({ ...original, request: { ...original.request, idempotency_key: "retry-2" } })).not.toBe(fingerprint)
  expect(creationFingerprint({ ...original, request: { ...original.request, source: { ...original.request.source, collection_id: "space-2" } } })).not.toBe(fingerprint)
})

test("server-authenticated actor remains excluded from creationFingerprint", () => {
  const original = operation(URL_INPUT)
  expect(creationFingerprint({ ...original, metadata: {
    ...original.metadata, actor: { kind: "delegated", purpose: "rss", grant_id: "grant-1" },
  } })).toBe(creationFingerprint(original))
})
