import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test } from "vitest"
import { filetransVocabulary } from "./dashscope-vocabulary.js"

test("a late rejection of a shared old vocabulary cannot evict its replacement", async () => {
  const cacheDir = await mkdtemp(join(tmpdir(), "mirabase-vocabulary-race-"))
  let created = 0
  const request = async (_url: string, init: RequestInit): Promise<unknown> => {
    const body = JSON.parse(String(init.body))
    return body.input.action === "create_vocabulary" ? { output: { vocabulary_id: `vocab-${++created}` } } : { output: { status: "OK" } }
  }
  const options = { cacheDir, words: ["Mirabase"], model: "model", baseUrl: "https://example.test", key: "fake", request, signal: AbortSignal.timeout(10_000) }
  try {
    const first = await filetransVocabulary(options)
    const second = await filetransVocabulary(options)
    expect(first.id).toBe(second.id)
    await first.forget()
    const replacement = await filetransVocabulary(options)
    expect(replacement.id).not.toBe(first.id)
    await second.forget()
    expect((await filetransVocabulary(options)).id).toBe(replacement.id)
    expect(created).toBe(2)
  } finally { await rm(cacheDir, { recursive: true, force: true }) }
})
