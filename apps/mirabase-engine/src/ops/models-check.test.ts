import { describe, expect, test } from "vitest"

import { createHashEmbedder, type Embedder } from "../adapters/embedding.js"
import { checkModels, formatModelRows } from "./models-check.js"

const vectors = (dimensions: number): Embedder => ({
  model: "local:test-embed",
  embed: async (texts) => texts.map(() => new Array<number>(dimensions).fill(0.1)),
})

describe("checkModels", () => {
  test("reports a working embedder and LLM, and the slots that are off", async () => {
    const rows = await checkModels(
      { LLM_BASE_URL: "https://llm.example/v1", LLM_MODEL: "some-model", LLM_API_KEY: "secret-value", MIRABASE_RERANK: "none" },
      { embedder: () => vectors(1024), chat: async () => ({ ok: true }) },
    )

    expect(rows.map((row) => [row.slot, row.status])).toEqual([
      ["embeddings", "ok"], ["answers", "ok"], ["reranker", "off"], ["ocr", "off"], ["transcription", "off"],
    ])
    expect(formatModelRows(rows)).toContain("some-model at llm.example (openai)")
    expect(formatModelRows(rows)).not.toContain("secret-value")
  })

  test("fails when the embedder returns another vector size than the configured one", async () => {
    const rows = await checkModels({ MIRABASE_RERANK: "none" }, { embedder: () => vectors(768) })

    expect(rows[0]).toMatchObject({ slot: "embeddings", status: "failed" })
    expect(rows[0]?.detail).toContain("768")
  })

  test("fails the answers slot with the provider's reason when the chat call is refused", async () => {
    const rows = await checkModels(
      { LLM_BASE_URL: "https://llm.example/v1", LLM_MODEL: "some-model", MIRABASE_RERANK: "none" },
      { embedder: () => vectors(1024), chat: async () => ({ ok: false, reason: "llm status 401" }) },
    )

    expect(rows[1]).toEqual({ slot: "answers", status: "failed", detail: "some-model at llm.example (openai): llm status 401" })
  })

  test("names the offline embedder, the stand-in model and configured recognition commands without calling them", async () => {
    const rows = await checkModels({
      LLM_BASE_URL: "http://stub-model:4414/v1", LLM_MODEL: "stub-answer", MIRABASE_RERANK: "none",
      MIRABASE_OCR_CMD: "node /app/dist/recognition/openai-cli.js ocr {input}", MIRABASE_ASR: "none",
    }, {
      embedder: () => createHashEmbedder(),
      chat: async () => { throw new Error("the stand-in model must not be called") },
    })

    expect(rows.map((row) => row.status)).toEqual(["offline", "standin", "off", "on", "off"])
  })

  test("says what to set when no LLM is configured", async () => {
    const rows = await checkModels({ MIRABASE_RERANK: "none" }, { embedder: () => vectors(1024) })

    expect(rows[1]?.status).toBe("off")
    expect(rows[1]?.detail).toContain("LLM_BASE_URL")
  })
})
