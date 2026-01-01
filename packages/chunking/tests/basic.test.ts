import { describe, expect, test } from "vitest"
import { chunkText } from "@mirabase/chunking"

describe("chunker", () => {
  test("keeps short text as a single chunk", () => {
    expect(chunkText("一句话。")).toEqual(["一句话。"])
  })

  test("splits long text and keeps every chunk bounded", () => {
    const paragraph = "这是关于个人记忆系统设计的一段说明。".repeat(20)
    const long = [paragraph, paragraph, paragraph].join("\n\n")
    const chunks = chunkText(long)
    expect(chunks.length).toBeGreaterThan(1)
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(950)
      expect(chunk.trim().length).toBeGreaterThan(0)
    }
  })
})

