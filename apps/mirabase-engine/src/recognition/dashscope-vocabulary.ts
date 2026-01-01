import { createHash, randomUUID } from "node:crypto"
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { DiarizationError } from "./diarization-contract.js"

const MAX_CACHED_VOCABULARIES = 128
const ID = /^[a-zA-Z0-9_-]{1,256}$/u
type Request = (url: string, init: RequestInit) => Promise<unknown>

function output(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || !("output" in value)) return undefined
  return typeof value.output === "object" && value.output !== null ? value.output as Record<string, unknown> : undefined
}

async function cachedId(path: string): Promise<unknown> {
  return readFile(path, "utf8").then(raw => JSON.parse(raw) as unknown).catch(() => undefined)
}

async function withCacheLock<T>(directory: string, signal: AbortSignal, use: () => Promise<T>): Promise<T> {
  const lock = join(directory, ".lock")
  // Also fences distinct keys so concurrent CLI processes cannot overrun the local cap.
  for (;;) {
    signal.throwIfAborted()
    try { await mkdir(lock); break }
    catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "EEXIST") throw error
      const age = await stat(lock).then(info => Date.now() - info.mtimeMs, () => 0)
      // All lock holders are bounded to at most 30s. Recover a killed CLI.
      if (age > 120_000) await rm(lock, { recursive: true, force: true })
      else await delay(50, undefined, { signal })
    }
  }
  try { return await use() }
  finally { await rm(lock, { recursive: true, force: true }) }
}

/**
 * CLI processes share a bounded local cache; only a credential-scoped digest and vendor ID
 * are stored, never keys or words. No time eviction: remote vocabularies are durable and
 * expiring a local hit would create another billable/quota resource. A rejected ID is evicted.
 */
export async function filetransVocabulary(options: {
  readonly words: readonly string[]
  readonly model: string
  readonly baseUrl: string
  readonly key: string
  readonly cacheDir?: string
  readonly request: Request
  readonly signal: AbortSignal
}): Promise<{ readonly id: string; forget(): Promise<void> }> {
  const words = [...new Set(options.words)].sort()
  const directory = options.cacheDir ?? join(tmpdir(), "mirabase-asr-vocabulary-cache")
  const hash = createHash("sha256").update(JSON.stringify([options.baseUrl, options.key, options.model, words])).digest("hex")
  const path = join(directory, `${hash}.json`)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const handle = (id: string) => ({
    id,
    forget: () => withCacheLock(directory, AbortSignal.timeout(5_000), async () => {
      // Another request may already have replaced the rejected ID. Its cache survives.
      if (await cachedId(path) === id) await rm(path, { force: true })
    }),
  })
  return withCacheLock(directory, options.signal, async () => {
    const cached = await cachedId(path)
    if (typeof cached === "string" && ID.test(cached)) return handle(cached)
    const files = await readdir(directory)
    if (files.filter(name => /^[a-f0-9]{64}\.json$/u.test(name)).length >= MAX_CACHED_VOCABULARIES) throw new DiarizationError("quota")
    const call = (input: Record<string, unknown>) => options.request(`${options.baseUrl}/services/audio/asr/customization`, {
      method: "POST", headers: { authorization: `Bearer ${options.key}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "speech-biasing", input }),
    })
    const created = output(await call({ action: "create_vocabulary", target_model: options.model, prefix: "mirabase", vocabulary: words.map(text => ({ text, weight: 4 })) }))
    const id = created?.["vocabulary_id"]
    if (typeof id !== "string" || !ID.test(id)) throw new DiarizationError("filetrans_unavailable")
    try {
      for (;;) {
        options.signal.throwIfAborted()
        const ready = output(await call({ action: "query_vocabulary", vocabulary_id: id }))
        if (ready?.["status"] === "OK") break
        if (!["PENDING", "DEPLOYING", "UPDATING"].includes(String(ready?.["status"]))) throw new DiarizationError("filetrans_unavailable")
        await delay(250, undefined, { signal: options.signal })
      }
      const temporary = `${path}.${randomUUID()}.tmp`
      try {
        await writeFile(temporary, JSON.stringify(id), { mode: 0o600 })
        await rename(temporary, path)
      } finally { await rm(temporary, { force: true }) }
      return handle(id)
    } catch (error) {
      // A vocabulary that never became reusable should not consume remote quota forever.
      // The bounded request may already be aborted; cleanup is then best-effort.
      await call({ action: "delete_vocabulary", vocabulary_id: id }).catch(() => undefined)
      throw error
    }
  })
}
