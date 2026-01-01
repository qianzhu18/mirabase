import { createHmac } from "node:crypto"

import { expect, test } from "vitest"

import { createEngine } from "../engine.js"
import { hashParts } from "../processing/lineage-hash.js"
import { createAccountMemoryFingerprint } from "./fingerprint.js"

test("forgotten matching is a domain-separated HMAC, not a guessable public digest", () => {
  const key = "account-memory-unit-test-key"
  const fingerprint = createAccountMemoryFingerprint({ MIRABASE_ACCOUNT_MEMORY_KEY_SECRET: key })
  const actual = fingerprint("tenant", "alice", "preference", " concise replies ")
  expect(actual).toBe(createHmac("sha256", key).update(JSON.stringify([
    "mirabase.account-memory.forgotten/1", "tenant", "alice", "preference", "concise replies",
  ])).digest("hex"))
  expect(actual).not.toBe(hashParts(["tenant", "alice", "preference", "concise replies"]))
  expect(actual).not.toBe(createAccountMemoryFingerprint({
    MIRABASE_ACCOUNT_MEMORY_KEY_SECRET: "a-different-server-key",
  })("tenant", "alice", "preference", "concise replies"))
})

test("missing keys fail closed in every mode and production rejects startup before opening a database", async () => {
  const missing = createAccountMemoryFingerprint({})
  expect(() => missing("tenant", "alice", "fact", "text")).toThrow("fingerprint key is not configured")
  expect(() => createAccountMemoryFingerprint({ NODE_ENV: "production", MIRABASE_ACCOUNT_MEMORY_KEY_SECRET: "  " }))
    .toThrow("MIRABASE_ACCOUNT_MEMORY_KEY_SECRET is required in production")
  await expect(createEngine({ l0Dir: "/unused", env: { NODE_ENV: "production" } }))
    .rejects.toThrow("MIRABASE_ACCOUNT_MEMORY_KEY_SECRET is required in production")
})
