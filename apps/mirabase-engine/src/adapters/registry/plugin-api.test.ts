import { fileURLToPath } from "node:url"

import { afterEach, describe, expect, test } from "vitest"

import { createEmbedderFromEnv } from "../embedding.js"
import {
  checkEmbeddingProvider,
  PROVIDER_PORTS,
  registerProviderPlugin,
  type EmbeddingProvider,
  type MirabaseProviderPlugin,
} from "./plugin-api.js"
import { loadProviderPlugins } from "./plugins.js"
import { providerRegistries } from "./ports.js"

// The "add a model provider" recipe of docs/architecture.md, done the way a deployment does it: the example plugin is
// loaded from its file through MIRABASE_PROVIDER_PLUGINS, selected with MIRABASE_EMBEDDING and checked by the
// conformance kit. If the plugin interface changes, this test and the example fail together, so the docs cannot drift.

const EXAMPLE = fileURLToPath(new URL("../fixtures/example-embedding-plugin.mjs", import.meta.url))

afterEach(() => {
  for (const registry of Object.values(providerRegistries)) registry.clear()
})

describe("provider plugin recipe", () => {
  test("the example plugin loads from its file, is selectable by name and passes the conformance kit", async () => {
    expect(await loadProviderPlugins({ MIRABASE_PROVIDER_PLUGINS: EXAMPLE })).toEqual(["example-trigrams"])
    const embedder = createEmbedderFromEnv({ MIRABASE_EMBEDDING: "example-trigrams", MIRABASE_EXAMPLE_EMBED_DIM: "128" })
    // A label other than 1024 dimensions carries its size: it names the vector space.
    expect(embedder.model).toBe("example-trigrams-v1@128")
    expect(embedder.dimensions).toBe(128)
    const report = await checkEmbeddingProvider(embedder)
    expect(report.checks.filter((check) => !check.ok)).toEqual([])
    expect(report.ok).toBe(true)
  })

  test("a plugin typed against plugin-api.ts registers in-process the same way", async () => {
    const plugin = {
      name: "typed-example",
      register(api) {
        api.embedding.register("typed-example", (): EmbeddingProvider => ({
          model: "typed-example-v1",
          dimensions: 8,
          async embed(texts) {
            return texts.map(() => [1, 0, 0, 0, 0, 0, 0, 0])
          },
        }))
      },
    } satisfies MirabaseProviderPlugin
    registerProviderPlugin(plugin)
    expect(providerRegistries.embedding.ids()).toEqual(["typed-example"])
    expect(createEmbedderFromEnv({ MIRABASE_EMBEDDING: "typed-example" }).model).toBe("typed-example-v1@8")
  })

  test("the public module lists the eight ports", () => {
    expect(PROVIDER_PORTS).toEqual(["embedding", "rerank", "answer", "distill", "classify", "ocr", "asr", "web_search"])
  })
})
