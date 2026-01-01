import { Readable } from "node:stream"
import { join } from "node:path"

import { describe, expect, test } from "vitest"

import {
  ProcessorSecretEnvelopeError,
  StorageRootError,
  mergeProcessorSecrets,
  readProcessorSecrets,
  resolveStorageLayout,
} from "./runtime-boundary.js"

describe("processor runtime boundary", () => {
  test("reads an allowlisted secret envelope from anonymous stdin", async () => {
    // Given: a versioned envelope with distinct secret canaries.
    const envelope = JSON.stringify({
      version: 1,
      secrets: {
        LLM_API_KEY: "llm-canary",
        MIRABASE_EMBED_API_KEY: "embed-canary",
        DASHSCOPE_API_KEY: "dashscope-canary",
        JINA_API_KEY: "jina-canary",
        TINYFISH_API_KEY: "tinyfish-canary",
        MIRABASE_ACCOUNT_MEMORY_KEY_SECRET: "account-memory-canary",
      },
    })

    // When: the opted-in processor consumes its anonymous stdin stream.
    const secrets = await readProcessorSecrets(
      Readable.from([Buffer.from(envelope)]),
      { MIRABASE_SECRETS_STDIN: "1" },
    )

    // Then: the parsed secret map contains exactly the allowlisted values.
    expect(secrets).toEqual({
      LLM_API_KEY: "llm-canary",
      MIRABASE_EMBED_API_KEY: "embed-canary",
      DASHSCOPE_API_KEY: "dashscope-canary",
      JINA_API_KEY: "jina-canary",
      TINYFISH_API_KEY: "tinyfish-canary",
      MIRABASE_ACCOUNT_MEMORY_KEY_SECRET: "account-memory-canary",
    })
  })

  test("rejects unknown secret keys without reflecting their values", async () => {
    // Given: an envelope containing a key outside the processor allowlist.
    const input = Readable.from([
      Buffer.from(JSON.stringify({
        version: 1,
        secrets: { UNKNOWN_SECRET: "must-not-be-reflected" },
      })),
    ])

    // When: the stdin boundary parses the envelope.
    const result = readProcessorSecrets(input, { MIRABASE_SECRETS_STDIN: "1" })

    // Then: it emits only a typed, value-free boundary error.
    await expect(result).rejects.toEqual(new ProcessorSecretEnvelopeError("invalid"))
  })

  test("rejects the retired FIRECRAWL_API_KEY instead of quietly accepting it", async () => {
    const input = Readable.from([
      Buffer.from(JSON.stringify({ version: 1, secrets: { FIRECRAWL_API_KEY: "must-not-be-accepted" } })),
    ])

    const result = readProcessorSecrets(input, { MIRABASE_SECRETS_STDIN: "1" })

    await expect(result).rejects.toEqual(new ProcessorSecretEnvelopeError("invalid"))
  })

  test("rejects the retired COHERE_API_KEY instead of quietly accepting it", async () => {
    // Given: an envelope still carrying the retired provider's credential.
    const input = Readable.from([
      Buffer.from(JSON.stringify({ version: 1, secrets: { COHERE_API_KEY: "must-not-be-accepted" } })),
    ])

    // When: the stdin boundary parses the envelope.
    const result = readProcessorSecrets(input, { MIRABASE_SECRETS_STDIN: "1" })

    // Then: it fails closed with the same typed, value-free boundary error.
    await expect(result).rejects.toEqual(new ProcessorSecretEnvelopeError("invalid"))
  })

  test("rejects the retired TAVILY_API_KEY instead of retaining a dead provider credential", async () => {
    const input = Readable.from([
      Buffer.from(JSON.stringify({ version: 1, secrets: { TAVILY_API_KEY: "must-not-be-accepted" } })),
    ])

    const result = readProcessorSecrets(input, { MIRABASE_SECRETS_STDIN: "1" })

    await expect(result).rejects.toEqual(new ProcessorSecretEnvelopeError("invalid"))
  })

  test("keeps secret canaries out of process environment", () => {
    // Given: public process configuration and separately parsed secrets.
    const publicEnvironment = {
      MIRABASE_STORAGE_ROOT: "/Volumes/Evo/storage",
      MIRABASE_SECRETS_STDIN: "1",
    }
    const canary = "stdin-only-canary"

    // When: runtime configuration is merged into a new value.
    const runtimeEnvironment = mergeProcessorSecrets(publicEnvironment, {
      LLM_API_KEY: canary,
    })

    // Then: the input/process environment remains secret-free.
    expect(publicEnvironment).not.toHaveProperty("LLM_API_KEY")
    expect(process.env["LLM_API_KEY"]).not.toBe(canary)
    expect(runtimeEnvironment["LLM_API_KEY"]).toBe(canary)
  })

  test("keeps orchestrator-injected environment secrets when stdin envelopes are not enabled", () => {
    // Given: ECS/CloudFormation injects a secret directly into the task environment.
    const publicEnvironment = {
      MIRABASE_EMBEDDING: "dashscope",
      DASHSCOPE_API_KEY: "ecs-injected-canary",
    }

    // When: the runtime boundary is not in anonymous stdin mode.
    const runtimeEnvironment = mergeProcessorSecrets(publicEnvironment, {})

    // Then: the injected value remains visible to the engine startup path.
    expect(runtimeEnvironment["MIRABASE_EMBEDDING"]).toBe("dashscope")
    expect(runtimeEnvironment["DASHSCOPE_API_KEY"]).toBe("ecs-injected-canary")
  })

  test("stdin envelope mode still strips public environment secrets before merging", () => {
    // Given: a bundled processor launch where the parent should provide secrets
    // through stdin rather than inherited environment variables.
    const publicEnvironment = {
      MIRABASE_SECRETS_STDIN: "1",
      DASHSCOPE_API_KEY: "public-env-canary",
    }

    // When: the stdin envelope is merged.
    const runtimeEnvironment = mergeProcessorSecrets(publicEnvironment, {
      DASHSCOPE_API_KEY: "stdin-envelope-canary",
    })

    // Then: the stdin envelope wins and public inherited secret material is not kept.
    expect(runtimeEnvironment["DASHSCOPE_API_KEY"]).toBe("stdin-envelope-canary")
  })

  // `toEqual` on the whole layout so that any added local data directory fails the test.
  test("derives every persistent path from the mounted storage root", () => {
    // Given: the storage root supplied by the vault-owning parent process.
    const root = "/Volumes/Evo/storage"

    // When: the engine resolves its storage layout.
    const layout = resolveStorageLayout({
      MIRABASE_STORAGE_ROOT: root,
      MIRABASE_SECRETS_STDIN: "1",
    })

    // Then: L0 remains a strict descendant of that root, and nothing else is on disk.
    expect(layout).toEqual({ root, l0: join(root, "l0") })
  })

  test("fails closed when bundled stdin mode has no storage root", () => {
    // Given: a bundled processor launch with no vault-owned storage root.
    const environment = { MIRABASE_SECRETS_STDIN: "1" }

    // When: the engine resolves its write boundary.
    const action = () => resolveStorageLayout(environment)

    // Then: startup stops before a default plaintext directory can be selected.
    expect(action).toThrow(new StorageRootError())
  })
})
