import { expect, test } from "vitest"

import { hashBytes, hashParts, stableArtifactId, stableDerivationId, stableRunId } from "./lineage-hash.js"

// The output of `hashParts` is the id of artifacts, runs and derivations. If it changes, existing lineage breaks
// silently: old rows stay, new rows get new ids, ON CONFLICT does not fire and a parallel graph grows. These byte-exact
// golden values must never change; a different hash scheme requires a migration.

test("hashParts keeps its golden digests", () => {
  expect(hashParts([])).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855")
  expect(hashParts(["a"])).toBe("836501e69990183d068ed21dd9ddc6745d87d9a84db343d9993c562dedc49374")
  expect(hashParts(["a", "b"])).toBe("d3bfd0a218bb20b3c8a571e4fff25d38b41887aa708d3f87c0fa2ae170bed6d9")
  expect(hashParts([1, 2, 3])).toBe("ebc6efadeb2599cdde53c176552a2fb2ad99bef058dda6a4b8c95912ea671595")
  expect(hashParts([0.1234567, -0.9876543])).toBe(
    "149e51201e1bf7f2d7187600a3b925235485b39cf70d1f27d65cbd48eb127d22",
  )
})

// The frame format `byte length:value;` exists so that these two inputs hash differently.
test("hashParts stays unambiguous across element boundaries", () => {
  expect(hashParts(["ab", ""])).toBe("d7c7ac5f7369f10019e1974aec4d11cdc99f8a75e29f01872d528db5914a2265")
  expect(hashParts(["ab", ""])).not.toBe(hashParts(["a", "b"]))
  expect(hashParts(["x;1:y"])).toBe("c5395759d447025873e111e0c70b92305f5d4dd9c86bb57f05ed51d0f7d56400")
  expect(hashParts(["x;1:y"])).not.toBe(hashParts(["x", "y"]))
})

// The length prefix counts UTF-8 bytes, not UTF-16 code units.
test("hashParts frames multi-byte values by byte length", () => {
  expect(hashParts(["中文", "tail"])).toBe("20fb7878a5813402fbbc64770e46c0218d201248078d3e2e650a321122e37ae1")
})

// A 1024-dimension vector crosses the internal flush threshold; batching must not change the digest. The values are
// exact binary fractions: Math.sin's last bit differs between x86-64 and arm64 builds of Node, which made the golden
// digest depend on the machine that computed it.
test("hashParts is unaffected by internal chunking of the digest stream", () => {
  const vector = Array.from({ length: 1024 }, (_, index) => (((index * 37) % 1024) - 512) / 4096)
  expect(hashParts(["hash-v1", ...vector])).toBe(
    "fd88654f7fde58dd512757c789c23b5ba066ab39c5be125bf07b3a4da7fed531",
  )
})

test("hashBytes keeps its golden digest", () => {
  expect(hashBytes("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855")
  expect(hashBytes("mirabase")).toBe(hashBytes(new TextEncoder().encode("mirabase")))
})

test("stable ids keep their shape and value", () => {
  const artifactId = stableArtifactId({
    kind: "chunk",
    sourceTable: "chunks",
    sourceId: "chk_fixture",
    modelId: "hash-v1",
  })
  expect(artifactId).toMatch(/^art_[0-9a-f]{32}$/)
  expect(artifactId).toBe(stableArtifactId({
    kind: "chunk",
    sourceTable: "chunks",
    sourceId: "chk_fixture",
    modelId: "hash-v1",
  }))
  // `modelId` is part of the id: a different embedding model must yield a new artifact, or a re-embed would overwrite
  // old lineage.
  expect(artifactId).not.toBe(stableArtifactId({
    kind: "chunk",
    sourceTable: "chunks",
    sourceId: "chk_fixture",
    modelId: "dashscope:text-embedding-v4",
  }))

  expect(stableRunId({
    versionId: "ver_fixture",
    operation: "index",
    attempt: 1,
    inputHash: "deadbeef",
  })).toMatch(/^run_[0-9a-f]{32}$/)

  expect(stableDerivationId({
    inputArtifactId: artifactId,
    outputArtifactId: artifactId,
    relation: "embedded",
  })).toMatch(/^drv_[0-9a-f]{32}$/)
})
