import { expect, test } from "vitest"

import { DeveloperApiConfigurationError, resolveDeveloperApiConfig, resolveWebhookSecretKey } from "../developer-api/config.js"
import { createWebhookSecretBox, generateWebhookSecret, signWebhookPayload, verifyWebhookSignature } from "./secret.js"

// Encrypted storage of the signing secret, and signing. No database.

const KEY = Buffer.alloc(32, 9)
const BINDING = { tenantId: "tenant-a", webhookId: "whk_1" }

test("seals and opens a secret, and fails to open under another tenant or webhook id, another encryption key, or after tampering", () => {
  const box = createWebhookSecretBox(KEY)
  const secret = generateWebhookSecret()
  const sealed = box.seal(secret, BINDING)
  expect(sealed.nonce).toHaveLength(12)
  expect(sealed.ciphertext.toString("utf8")).not.toContain(secret.slice(6))
  expect(box.open(sealed, BINDING)).toBe(secret)
  // Sealing the same secret twice uses different nonces.
  expect(box.seal(secret, BINDING).nonce.equals(sealed.nonce)).toBe(false)
  expect(() => box.open(sealed, { ...BINDING, webhookId: "whk_2" })).toThrow()
  expect(() => box.open(sealed, { ...BINDING, tenantId: "tenant-b" })).toThrow()
  expect(() => createWebhookSecretBox(Buffer.alloc(32, 1)).open(sealed, BINDING)).toThrow()
  const tampered = Buffer.from(sealed.ciphertext)
  tampered[0] = (tampered[0] ?? 0) ^ 1
  expect(() => box.open({ ...sealed, ciphertext: tampered }, BINDING)).toThrow()
})

test("signatures match the SDK vectors, the time window is 5 minutes, and any matching v1 is accepted", () => {
  const body = '{"type":"space.changes"}'
  const header = signWebhookPayload("whsec_test", 1_700_000_000, body)
  expect(header).toBe("t=1700000000,v1=c61dd2e85730e87bcc01da4f3def4257fa40c61c6e792a34051971ee140f7579")
  expect(verifyWebhookSignature({ secret: "whsec_test", header, body, nowSeconds: 1_700_000_300 })).toBe(true)
  expect(verifyWebhookSignature({ secret: "whsec_test", header, body, nowSeconds: 1_700_000_301 })).toBe(false)
  expect(verifyWebhookSignature({ secret: "whsec_test", header: `t=1700000000,v1=${"0".repeat(64)},${header.split(",")[1] ?? ""}`, body, nowSeconds: 1_700_000_000 })).toBe(true)
  expect(verifyWebhookSignature({ secret: "whsec_test", header: "v1=abc", body, nowSeconds: 1_700_000_000 })).toBe(false)
})

test("the encryption key is not parsed when the feature is off, is undefined when unset, and a malformed value fails at startup without echoing it", () => {
  const good = KEY.toString("base64")
  expect(resolveWebhookSecretKey({ MIRABASE_DEVELOPER_WEBHOOK_SECRET_KEY: "garbage" })).toBeUndefined()
  const on = { MIRABASE_DEVELOPER_API: "on", MIRABASE_API_KEY: "k" }
  expect(resolveWebhookSecretKey(on)).toBeUndefined()
  expect(resolveWebhookSecretKey({ ...on, MIRABASE_DEVELOPER_WEBHOOK_SECRET_KEY: good })?.equals(KEY)).toBe(true)
  expect(resolveWebhookSecretKey({ ...on, MIRABASE_DEVELOPER_WEBHOOK_SECRET_KEY: KEY.toString("base64url") })?.equals(KEY)).toBe(true)
  for (const bad of ["garbage", Buffer.alloc(16).toString("base64"), Buffer.alloc(33).toString("base64")]) {
    expect(() => resolveDeveloperApiConfig({ ...on, MIRABASE_DEVELOPER_WEBHOOK_SECRET_KEY: bad })).toThrow(DeveloperApiConfigurationError)
    expect(() => resolveWebhookSecretKey({ ...on, MIRABASE_DEVELOPER_WEBHOOK_SECRET_KEY: bad })).toThrow(/^MIRABASE_DEVELOPER_WEBHOOK_SECRET_KEY must be 32 bytes in base64$/u)
  }
})
