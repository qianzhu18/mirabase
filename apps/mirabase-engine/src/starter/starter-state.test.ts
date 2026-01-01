import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, expect, test } from "vitest"

import { starterApiUrl, starterBanner } from "./starter-serve.js"
import { applySecrets, loadOrCreateSecrets, readCredentials, writeCredentials } from "./starter-state.js"

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "mirabase-starter-"))
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

test("secrets are generated once, private, and read back unchanged", async () => {
  const first = await loadOrCreateSecrets(join(dir, "starter"))
  expect(first.created).toBe(true)
  expect(first.secrets.objectKeySecret).toMatch(/^[0-9a-f]{64}$/u)
  expect((await stat(join(dir, "starter", "secrets.json"))).mode & 0o777).toBe(0o600)
  const second = await loadOrCreateSecrets(join(dir, "starter"))
  expect(second).toEqual({ secrets: first.secrets, created: false })
})

test("a damaged secrets file stops the start instead of being replaced", async () => {
  await loadOrCreateSecrets(dir)
  await writeFile(join(dir, "secrets.json"), "{\"operatorKey\": \"\"}")
  await expect(loadOrCreateSecrets(dir)).rejects.toThrow(/not a starter secrets file/u)
})

test("a variable the deployment sets wins over the generated secret", async () => {
  const { secrets } = await loadOrCreateSecrets(dir)
  const env: NodeJS.ProcessEnv = { MIRABASE_OBJECT_STORE_KEY_SECRET: "operator-managed", MIRABASE_API_KEY: " " }
  applySecrets(env, secrets)
  expect(env["MIRABASE_OBJECT_STORE_KEY_SECRET"]).toBe("operator-managed")
  expect(env["MIRABASE_API_KEY"]).toBe(secrets.operatorKey)
  expect(env["MIRABASE_ACCOUNT_MEMORY_KEY_SECRET"]).toBe(secrets.memoryKeySecret)
})

test("credentials round-trip and are private", async () => {
  expect(await readCredentials(dir)).toBeUndefined()
  const credentials = { api_url: "http://127.0.0.1:4010", api_key: "mb_live_x", tenant_id: "local", space_id: "col_1", key_id: "key_1" }
  await writeCredentials(dir, credentials)
  expect(await readCredentials(dir)).toEqual(credentials)
  expect((await stat(join(dir, "credentials.json"))).mode & 0o777).toBe(0o600)
  expect(JSON.parse(await readFile(join(dir, "credentials.json"), "utf8"))).toEqual(credentials)
})

test("the banner never prints the whole key: a prefix on the start that created it, and names the model mode", () => {
  const credentials = { api_url: "http://127.0.0.1:4010", api_key: ["mb_live", "secretsecretsecret"].join("_"), tenant_id: "local", space_id: "col_1", key_id: "key_1" }
  const lockClient = {} as never
  const env = { MIRABASE_PUBLIC_BASE_URL: "http://127.0.0.1:4010/" }
  expect(starterApiUrl(env)).toBe("http://127.0.0.1:4010")
  expect(starterApiUrl({ MIRABASE_PORT: "5000" })).toBe("http://127.0.0.1:5000")
  const first = starterBanner({ credentials, openedTenant: true, lockClient }, env)
  expect(first).toContain("mb_live_secr…")
  expect(first).not.toContain("mb_live_secretsecretsecret")
  expect(first).toContain("Answers:    no model")
  expect(first).toContain("Embeddings: not configured")
  expect(first).toContain("Not for real data")
  const later = starterBanner({ credentials, openedTenant: false, lockClient }, { ...env, LLM_BASE_URL: "http://stub:4414/v1", LLM_MODEL: "stub-answer" })
  expect(later).not.toContain("mb_live_secr")
  expect(later).toContain("stand-in model")
  const bundled = { MIRABASE_EMBEDDING: "local", MIRABASE_EMBED_URL: "http://embeddings:8080/v1", MIRABASE_EMBED_MODEL: "qwen3-embedding-0.6b" }
  expect(starterBanner({ credentials, openedTenant: false, lockClient }, { ...env, ...bundled })).toContain("qwen3-embedding-0.6b, running on this machine")
  expect(starterBanner({ credentials, openedTenant: false, lockClient }, { ...env, MIRABASE_EMBEDDING: "hash" })).toContain("offline (hash)")
})
