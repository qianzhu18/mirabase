import { execFile } from "node:child_process"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"

import { afterEach, expect, test } from "vitest"

import { readRecognitionUsage, readRecognitionFallbacks } from "./usage-file.js"

const directories: string[] = []
const execFileAsync = promisify(execFile)
afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

/** Real CLI/process signal and HTTP protocol; fake only the media tools, S3 and fetch. */
async function cli(mode: "success" | "failed" | "cancel" | "timeout" | "no-speakers", hints?: { language: string }) {
  const dir = await mkdtemp(join(tmpdir(), "mirabase-diarization-cli-"))
  directories.push(dir)
  const chunkPath = join(dir, "chunk.wav")
  const hook = join(dir, "hooks.mjs")
  const eventsPath = join(dir, "events.jsonl")
  const usagePath = join(dir, "usage.jsonl")
  await writeFile(chunkPath, "fake PCM")
  await writeFile(eventsPath, "")
  await writeFile(hook, `
import { existsSync, appendFileSync } from "node:fs"
import { registerHooks } from "node:module"
const mode = ${JSON.stringify(mode)}
const chunkPath = ${JSON.stringify(chunkPath)}
const eventsPath = ${JSON.stringify(eventsPath)}
globalThis.recordEvent = (event) => appendFileSync(eventsPath, JSON.stringify(event) + "\\n")
globalThis.fetch = async (url, init) => {
  const path = String(url)
  recordEvent({ path, model: init.body ? JSON.parse(init.body).model : null, parameters: init.body ? JSON.parse(init.body).parameters : null })
  let body
  if (path.endsWith("/transcription")) {
    body = { output: { task_id: "test-task", task_status: "PENDING" } }
  } else if (path.includes("/tasks/")) {
    if (mode === "cancel" || mode === "timeout") {
      if (mode === "cancel") process.kill(process.pid, "SIGTERM")
      return await new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true })
        if (init.signal.aborted) reject(init.signal.reason)
      })
    }
    body = { output: { task_status: "SUCCEEDED", results: [{
      subtask_status: mode === "failed" ? "FAILED" : "SUCCEEDED",
      transcription_url: "https://dashscope-result.oss-ap-southeast-1.aliyuncs.com/result.json"
    }] }, usage: { duration: 5, input_tokens: 100, output_tokens: 10, total_tokens: 110 } }
  } else if (path.endsWith("/result.json")) {
    body = { transcripts: [{ text: "A. B. A again.", sentences: [7,2,7].map((speaker_id,i) => ({
      speaker_id: mode === "no-speakers" ? undefined : speaker_id, begin_time: i*1000, end_time: i*1000+900, text: ["A.","B.","A again."][i],
      words: [{ begin_time: i*1000, end_time: i*1000+900, text: ["A","B","A again"][i], punctuation: "." }]
    })) }] }
  } else if (path.endsWith("/generation")) body = { output: { text: "Sync fallback" }, usage: { seconds: 5 } }
  else throw new Error("Unexpected fake URL")
  return new Response(JSON.stringify(body))
}
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.endsWith("/recognition-audio.js") && context.parentURL?.endsWith("/asr-diarization.ts")) {
      const source = "export function createRecognitionAudioStore() { return { close() {}, async withAudio(path, options, use) { recordEvent('upload'); try { return await use('https://bucket.test/audio?signature=fake') } finally { recordEvent('delete') } } } }"
      return { url: "data:text/javascript," + encodeURIComponent(source), shortCircuit: true }
    }
    if (specifier === "./dashscope-media.js" && (context.parentURL?.endsWith("/dashscope-cli.ts") || context.parentURL?.endsWith("/asr-diarization.ts"))) {
      const source = new URL("./dashscope-media.ts", context.parentURL)
      const wrapper = "export * from " + JSON.stringify(source.href) + "; export async function runTool(executable) { return executable === 'ffprobe' ? '5' : '' }"
      return { url: "data:text/javascript," + encodeURIComponent(wrapper), shortCircuit: true }
    }
    if (specifier === "./dashscope-filetrans.js" && context.parentURL?.endsWith("/asr-diarization.ts")) {
      const source = new URL("./dashscope-filetrans.ts", context.parentURL)
      const wrapper = "import { transcribeFileAudio as actual } from " + JSON.stringify(source.href) + "; export const transcribeFileAudio = (options) => actual({ ...options, pollIntervalMs: 0 })"
      return { url: "data:text/javascript," + encodeURIComponent(wrapper), shortCircuit: true }
    }
    if (specifier === "./audio-chunks.js" && context.parentURL?.endsWith("/dashscope-cli.ts")) {
      const source = "export async function splitAudioChunks() { recordEvent('split'); return " + JSON.stringify([{ path: chunkPath, durationMs: 5000 }]) + " }"
      return { url: "data:text/javascript," + encodeURIComponent(source), shortCircuit: true }
    }
    if (specifier.startsWith(".") && specifier.endsWith(".js") && context.parentURL?.startsWith("file:")) {
      const source = new URL(specifier.slice(0,-3) + ".ts", context.parentURL)
      if (existsSync(source)) return nextResolve(source.href, context)
    }
    return nextResolve(specifier, context)
  }
})
`)
  const env = { ...process.env }
  delete env["NODE_USE_SYSTEM_CA"]
  delete env["NODE_EXTRA_CA_CERTS"]
  let status = 0
  let stdout = ""
  let stderr = ""
  try {
    const output = await execFileAsync(process.execPath, ["--experimental-transform-types", "--import", hook, join(import.meta.dirname, "dashscope-cli.ts"), "asr", chunkPath], {
      timeout: 10_000,
      env: { ...env, NODE_NO_WARNINGS: "1", MIRABASE_ASR_HINTS: hints === undefined ? "" : JSON.stringify(hints), DASHSCOPE_API_KEY: "fake-key", MIRABASE_ASR_DIARIZATION_ENABLED: "1", MIRABASE_ASR_FILETRANS_TIMEOUT_MS: mode === "timeout" ? "100" : "5000", MIRABASE_RECOGNITION_CACHE_DIR: join(dir, "cache"), MIRABASE_PROVIDER_USAGE_FILE: usagePath },
    })
    stdout = output.stdout
    stderr = output.stderr
  } catch (error) {
    if (typeof error !== "object" || error === null || !("code" in error) || typeof error.code !== "number") throw error
    status = error.code
    stdout = "stdout" in error ? String(error.stdout) : ""
    stderr = "stderr" in error ? String(error.stderr) : ""
  }
  const events = (await readFile(eventsPath, "utf8")).trim().split("\n").map((line): unknown => JSON.parse(line))
  return { status, stdout, stderr, events, usage: await readRecognitionUsage(usagePath), fallbacks: await readRecognitionFallbacks(usagePath) }
}

test("CLI emits stable whole-recording speakers and word timing without chunking", async () => {
  const output = await cli("success")
  expect(output.status).toBe(0)
  expect(JSON.parse(output.stdout).diarization).toEqual({ status: "done" })
  const segments = JSON.parse(output.stdout).segments
  expect(segments.map((s: { speaker: string }) => s.speaker)).toEqual(["spk1", "spk2", "spk1"])
  expect(segments[2]).toMatchObject({ start_ms: 2000, end_ms: 2900, words: [{ text: "A again.", start_ms: 2000, end_ms: 2900 }] })
  expect(output.events).toContain("delete")
  expect(output.events).not.toContain("split")
  expect(output.fallbacks).toEqual([])
  expect(output.usage).toHaveLength(1)
  expect(output.usage[0]).toMatchObject({ model: "qwen-audio-3.1-asr-flash-filetrans", inputTokens: 100, units: 5 })
})

test.each(["failed", "timeout", "no-speakers"] as const)("CLI %s diarization cleans up then emits sync transcript without speakers", async (mode) => {
  const output = await cli(mode)
  expect(output.status).toBe(0)
  expect(JSON.parse(output.stdout)).toEqual({
    segments: [{ id: "segment-1", start_ms: 0, end_ms: 5000, text: "Sync fallback", words: [] }],
    diarization: { status: "failed", reason_code: mode === "timeout" ? "timeout" : "other" },
  })
  expect(output.events.indexOf("delete")).toBeLessThan(output.events.indexOf("split"))
  expect(output.usage.map((u) => [u.model, u.outcome])).toEqual([
    ["qwen-audio-3.1-asr-flash-filetrans", mode === "no-speakers" ? "ok" : "error"], ["qwen-audio-3.0-asr-flash", "ok"],
  ])
  expect(output.fallbacks).toEqual([mode === "timeout" ? "timeout" : "other"])
  expect(output.stderr).not.toContain("fake-key")
})

test("CLI SIGTERM cancels in-flight polling, cleans up, and never starts sync", async () => {
  const output = await cli("cancel")
  expect(output.status).toBe(1)
  expect(output.fallbacks).toEqual([])
  expect(output.stdout).toBe("")
  expect(output.events).toContain("delete")
  expect(output.events).not.toContain("split")
  expect(output.usage).toHaveLength(1)
  expect(output.usage[0]).toMatchObject({ outcome: "error" })
  expect(output.usage[0]?.units).toBeUndefined()
})


test("CLI passes language to both filetrans and its sync fallback", async () => {
  const output = await cli("failed", { language: "zh" })
  expect(output.status).toBe(0)
  expect(output.events).toContainEqual(expect.objectContaining({ model: "qwen-audio-3.1-asr-flash-filetrans", parameters: expect.objectContaining({ language_hints: ["zh"] }) }))
  expect(output.events).toContainEqual(expect.objectContaining({ model: "qwen-audio-3.0-asr-flash", parameters: expect.objectContaining({ asr_options: { language: "zh" } }) }))
})
