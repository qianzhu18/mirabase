import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, test } from "vitest"

import { createHashEmbedder } from "../adapters/embedding.js"
import { createNoopAnswerProvider, createNoopInsightProvider } from "../adapters/llm.js"
import { createNoopReranker } from "../adapters/rerank.js"
import type { Engine } from "../engine.js"
import { createEngine, engineConfigEnv } from "../engine.js"

// The Engine is passed to the worker pool, every job and every route, so its env is readable everywhere. Retrieval
// needs only a few MIRABASE_* settings per call (the two rerank options) and no credentials: adapters resolve those
// inside createEngine.

const SECRETS = {
  DASHSCOPE_API_KEY: "sk-dashscope-fake",
  JINA_API_KEY: "jina-fake",
  TINYFISH_API_KEY: "tinyfish-fake",
  LLM_API_KEY: "sk-llm-fake",
  FIRECRAWL_API_KEY: "fc-fake",
  MIRABASE_API_KEY: "bearer-fake",
  MIRABASE_PI_READ_TOKEN: "pi-read-fake",
  MIRABASE_ACCOUNT_MEMORY_KEY_SECRET: "account-memory-fake",
} as const

describe("engineConfigEnv", () => {
  test("the third deployment mode flag is allowlisted and credentials with the same prefix are not", () => {
    expect(engineConfigEnv({ ...SECRETS, MIRABASE_DEVELOPER_API: "on" })).toEqual({
      MIRABASE_DEVELOPER_API: "on",
    })
  })

  test("the legacy Office conversion flag is kept for the worker and host credentials are not", () => {
    expect(engineConfigEnv({ ...SECRETS, MIRABASE_LEGACY_OFFICE_ENABLED: "1", MIRABASE_UPLOAD_ALLOW_VIDEO_MEDIA_TYPE: "false" })).toEqual({
      MIRABASE_LEGACY_OFFICE_ENABLED: "1",
      MIRABASE_UPLOAD_ALLOW_VIDEO_MEDIA_TYPE: "false",
    })
    expect(engineConfigEnv({})).toEqual({})
  })

  test("no credential is kept", () => {
    const config = engineConfigEnv({ ...SECRETS })
    for (const [key, value] of Object.entries(SECRETS)) {
      expect(Object.keys(config), key).not.toContain(key)
      expect(Object.values(config), value).not.toContain(value)
    }
  })

  test("MIRABASE_* settings read per call during retrieval are kept", () => {
    const config = engineConfigEnv({
      ...SECRETS,
      MIRABASE_RERANK_MIN_SCORE: "off",
      MIRABASE_RERANK_RETURN: "pool",
    })
    expect(config).toEqual({ MIRABASE_RERANK_MIN_SCORE: "off", MIRABASE_RERANK_RETURN: "pool" })
  })

  test("the allowlist is by name, not by prefix and not a denylist by word shape", () => {
    // A denylist that only removes names containing KEY/TOKEN would keep all of these.
    const config = engineConfigEnv({
      PATH: "/usr/bin",
      HOME: "/Users/someone",
      AWS_SESSION: "asia-fake",
      OPENAI_SK: "sk-fake",
      npm_config_registry: "https://registry.example.com",
    })
    expect(config).toEqual({})
  })

  // Do not remove this test. A prefix allowlist leaks a whole class: credentials with the MIRABASE_ prefix are more
  // than MIRABASE_API_KEY, and excluding them one by one misses some without any signal. A named allowlist fails
  // closed, so a new variable is not exposed by default.
  test("credentials and paths with the MIRABASE_ prefix are not kept either", () => {
    const leaky = {
      MIRABASE_EMBED_API_KEY: "sk-embed-fake", // a real credential
      MIRABASE_SECRET: "raw-fake",
      MIRABASE_UPSTREAM_KEY: "upstream-fake",
      MIRABASE_STORAGE_ROOT: "/Users/someone/vault/path", // not a credential, but leaks a path
      MIRABASE_DATA_DIR: "/Users/someone/data",
    } as const
    const config = engineConfigEnv({ ...leaky, MIRABASE_RERANK_RETURN: "pool" })
    for (const [key, value] of Object.entries(leaky)) {
      expect(Object.keys(config), key).not.toContain(key)
      expect(Object.values(config), value).not.toContain(value)
    }
    expect(config).toEqual({ MIRABASE_RERANK_RETURN: "pool" })
  })

  test("a key whose value is undefined is not turned into a set value", () => {
    // A key deleted from process.env is undefined; turning it into "" or "undefined" would send resolveRerankMinScore
    // down the wrong branch.
    const config = engineConfigEnv({ MIRABASE_RERANK_RETURN: undefined })
    expect(config["MIRABASE_RERANK_RETURN"]).toBeUndefined()
  })
})

describe("createEngine env", () => {
  let l0Dir: string
  let engine: Engine

  beforeAll(async () => {
    l0Dir = mkdtempSync(join(tmpdir(), "mirabase-env-redaction-l0-"))
    engine = await createEngine(
      {
        l0Dir,
        env: { ...SECRETS, MIRABASE_RERANK_MIN_SCORE: "off", MIRABASE_EMBEDDING: "hash" },
      },
      {
        embedder: createHashEmbedder(),
        reranker: createNoopReranker(),
        answerer: createNoopAnswerProvider(),
        // The classifier is stubbed explicitly too. `LLM_API_KEY` is one of the credentials this fixture proves is not
        // leaked, and a key without BASE_URL/MODEL is an incomplete configuration: `createEventClassifierFromEnv` uses
        // the same `endpointsFromEnv` check as the answerer above and would throw. createEngine builds the classifier
        // from env, so without the stub the engine cannot be created.
        classifier: { classifyEvents: () => Promise.resolve({ kind: "not_configured" }), configured: false },
        // The same applies to the summarizer, which createEngine also builds from env.
        summarizer: createNoopInsightProvider(),
        snapshotter: {
          fetchPageHtml: () => Promise.resolve("<html><head></head><body>快照桩</body></html>"),
          downloadImage: () => Promise.resolve(undefined),
        },
      },
    )
  })

  afterAll(async () => {
    await engine.db.close()
    rmSync(l0Dir, { recursive: true, force: true })
  })

  test("the env attached to the Engine holds no credential", () => {
    // This pins the wiring: tests of the pure function alone stay green if the call in createEngine is removed.
    expect(JSON.stringify(engine.env)).not.toContain("fake")
    for (const key of Object.keys(SECRETS)) expect(Object.keys(engine.env), key).not.toContain(key)
  })

  test("retrieval options are still readable", () => {
    expect(engine.env["MIRABASE_RERANK_MIN_SCORE"]).toBe("off")
  })
})
