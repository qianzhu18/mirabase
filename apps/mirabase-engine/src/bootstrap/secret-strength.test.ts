import { randomBytes } from "node:crypto"

import { expect, test, vi } from "vitest"

import { checkSecretStrength, weakSecretReason, weakSecrets, WeakSecretError } from "./secret-strength.js"

const strong = (): string => randomBytes(32).toString("hex")

test.each([
  ["secret", "too_short"],
  ["example-operator-key", "too_short"],
  ["a".repeat(31), "too_short"],
  ["a".repeat(64), "low_entropy"],
  ["0101010101010101010101010101010101010101", "low_entropy"],
  ["changeme".repeat(4), "low_entropy"],
  ["password1234".repeat(3), "low_entropy"],
])("%s is weak: %s", (value, reason) => {
  expect(weakSecretReason(value)).toBe(reason)
})

test("what the generators produce passes: hex and base64 of 24 and 32 random bytes, and the AWS template's prefixed form", () => {
  for (let round = 0; round < 200; round += 1) {
    expect(weakSecretReason(randomBytes(24).toString("hex"))).toBeUndefined()
    expect(weakSecretReason(randomBytes(32).toString("hex"))).toBeUndefined()
    expect(weakSecretReason(randomBytes(32).toString("base64"))).toBeUndefined()
    expect(weakSecretReason(`op-${randomBytes(48).toString("base64url")}`)).toBeUndefined()
  }
})

test("only configured secrets are reported, by name and never by value", () => {
  expect(weakSecrets({})).toEqual([])
  expect(weakSecrets({ MIRABASE_API_KEY: strong(), MIRABASE_OBJECT_STORE_KEY_SECRET: strong() })).toEqual([])
  expect(weakSecrets({ MIRABASE_API_KEY: "  hunter2  ", MIRABASE_OBJECT_STORE_KEY_SECRET: "z".repeat(40) })).toEqual([
    { variable: "MIRABASE_API_KEY", reason: "too_short" },
    { variable: "MIRABASE_OBJECT_STORE_KEY_SECRET", reason: "low_entropy" },
  ])
})

test("refuse stops the start with the variable names and how to generate a value", () => {
  const warn = vi.fn()
  const environment = { MIRABASE_API_KEY: "hunter2-operator", MIRABASE_OBJECT_STORE_KEY_SECRET: strong() }
  let thrown: unknown
  try {
    checkSecretStrength(environment, "refuse", warn)
  } catch (error) {
    thrown = error
  }
  expect(thrown).toBeInstanceOf(WeakSecretError)
  const message = (thrown as WeakSecretError).message
  expect(message).toContain("MIRABASE_API_KEY")
  expect(message).toContain("openssl rand -hex 32")
  expect(message).not.toContain("MIRABASE_OBJECT_STORE_KEY_SECRET")
  expect(message).not.toContain("hunter2")
  expect(warn).not.toHaveBeenCalled()
})

test("warn lets the process start and reports the same text", () => {
  const warn = vi.fn()
  const weak = checkSecretStrength({ MIRABASE_OBJECT_STORE_KEY_SECRET: "secret" }, "warn", warn)
  expect(weak).toEqual([{ variable: "MIRABASE_OBJECT_STORE_KEY_SECRET", reason: "too_short" }])
  expect(warn).toHaveBeenCalledOnce()
  expect(warn.mock.calls[0]?.[0]).toContain("openssl rand -hex 32")
  expect(warn.mock.calls[0]?.[1]).toEqual(["MIRABASE_OBJECT_STORE_KEY_SECRET"])
})

test("strong secrets are silent in both modes", () => {
  const warn = vi.fn()
  const environment = { MIRABASE_API_KEY: strong(), MIRABASE_OBJECT_STORE_KEY_SECRET: strong() }
  expect(checkSecretStrength(environment, "refuse", warn)).toEqual([])
  expect(checkSecretStrength(environment, "warn", warn)).toEqual([])
  expect(warn).not.toHaveBeenCalled()
})

test("only the open build's entry refuses; every other entry starts and warns", async () => {
  const { readFile } = await import("node:fs/promises")
  const source = (file: string): Promise<string> => readFile(new URL(`../${file}`, import.meta.url), "utf8")
  expect(await source("developer-server.ts")).toContain('startEngineServer(createDeveloperApp, { weakSecrets: "refuse" })')
  expect(await source("server-runtime.ts")).toContain('options.weakSecrets ?? "warn"')
})
