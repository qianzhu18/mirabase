import { execFile } from "node:child_process"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"

import { afterEach, expect, test } from "vitest"

import { MIN_TRAILING_AUDIO_CHUNK_MS } from "./audio-chunks.js"
import { RECOGNITION_PERMANENT_FAILURE_EXIT_CODE, RECOGNITION_RATE_LIMITED_EXIT_CODE } from "./dashscope.js"

const execFileAsync = promisify(execFile)
const directories: string[] = []
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

/**
 * Runs the real CLI in a subprocess with real HTTP error classification; only the network and media tools are replaced,
 * to avoid the provider and ffprobe startup cost.
 */
async function runCli(
  responses: readonly { status: number; body: unknown }[],
  durationMs = MIN_TRAILING_AUDIO_CHUNK_MS,
  mode: "asr" | "ocr" = "asr",
): Promise<{ status: number; stdout: string; stderr: string }> {
  const directory = await mkdtemp(join(tmpdir(), "mirabase-dashscope-cli-"))
  directories.push(directory)
  const hook = join(directory, "hooks.mjs")
  const chunks: { path: string; durationMs: number }[] = []
  for (let index = 0; index < responses.length; index += 1) {
    const path = join(directory, `chunk-${index}.wav`)
    await writeFile(path, silentWav(index + 1, durationMs))
    chunks.push({ path, durationMs })
  }
  // `registerHooks` maps the `.js` relative imports in the source to `.ts` in an unbuilt worktree; parameter properties
  // are handled by Node's transform-types. The CLI's media probing and chunking use fixtures; recognition, caching and
  // error exits run the real implementation. ffprobe is not started in each subprocess: it is unrelated to these HTTP
  // and exit-code assertions and would compete for resources in parallel suites.
  await writeFile(hook, `
import { existsSync } from "node:fs"
import { registerHooks } from "node:module"
const chunks = ${JSON.stringify(chunks)}
const responses = ${JSON.stringify(responses)}
let call = 0
globalThis.fetch = async () => {
  const response = responses[Math.min(call++, responses.length - 1)]
  return new Response(JSON.stringify(response.body), { status: response.status })
}
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "./dashscope-media.js" && context.parentURL?.endsWith("/dashscope-cli.ts")) {
      const source = new URL("./dashscope-media.ts", context.parentURL)
      const recognition = new URL("./dashscope.ts", context.parentURL)
      const wrapper = "export * from " + JSON.stringify(source.href) + "; export async function runTool(executable) { if (executable !== 'ffprobe') throw new Error('Unexpected media tool: ' + executable); return '0' }; import { recognizeImageSpatial } from " + JSON.stringify(recognition.href) + "; export async function recognizeImageFile() { return recognizeImageSpatial({ filePath: 'input.png', bytes: Buffer.from('png'), width: 100, height: 100 }) }"
      return { url: "data:text/javascript," + encodeURIComponent(wrapper), shortCircuit: true }
    }
    if (specifier === "./audio-chunks.js" && context.parentURL?.endsWith("/dashscope-cli.ts")) {
      return { url: "data:text/javascript," + encodeURIComponent("export async function splitAudioChunks() { return " + JSON.stringify(chunks) + " }"), shortCircuit: true }
    }
    if (specifier.startsWith(".") && specifier.endsWith(".js") && context.parentURL?.startsWith("file:")) {
      const source = new URL(specifier.slice(0, -3) + ".ts", context.parentURL)
      if (existsSync(source)) return nextResolve(source.href, context)
    }
    return nextResolve(specifier, context)
  }
})
`)
  // fetch is stubbed; skip inherited CA setup that can stall macOS child startup.
  const childEnv = { ...process.env }
  delete childEnv["NODE_USE_SYSTEM_CA"]
  delete childEnv["NODE_EXTRA_CA_CERTS"]
  try {
    const result = await execFileAsync(process.execPath, [
      "--experimental-transform-types", "--import", hook,
      join(import.meta.dirname, "dashscope-cli.ts"), mode, chunks[0]?.path ?? "",
    ], {
      encoding: "utf8",
      timeout: 10_000,
      env: {
        ...childEnv,
        NODE_NO_WARNINGS: "1",
        DASHSCOPE_API_KEY: "test-cli-key",
        MIRABASE_DASHSCOPE_RETRY_BASE_MS: "0",
        MIRABASE_RECOGNITION_CACHE_DIR: join(directory, "cache"),
      },
    })
    return { status: 0, stdout: result.stdout, stderr: result.stderr }
  } catch (error) {
    if (typeof error !== "object" || error === null || !("code" in error) || typeof error.code !== "number") throw error
    return { status: error.code, stdout: "stdout" in error ? String(error.stdout) : "", stderr: "stderr" in error ? String(error.stderr) : "" }
  }
}

function silentWav(seed: number, durationMs: number): Buffer {
  const samples = durationMs * 16
  const bytes = Buffer.alloc(44 + samples * 2)
  bytes.write("RIFF", 0)
  bytes.writeUInt32LE(bytes.length - 8, 4)
  bytes.write("WAVEfmt ", 8)
  bytes.writeUInt32LE(16, 16)
  bytes.writeUInt16LE(1, 20)
  bytes.writeUInt16LE(1, 22)
  bytes.writeUInt32LE(16_000, 24)
  bytes.writeUInt32LE(32_000, 28)
  bytes.writeUInt16LE(2, 32)
  bytes.writeUInt16LE(16, 34)
  bytes.write("data", 36)
  bytes.writeUInt32LE(samples * 2, 40)
  // Each chunk has different bytes, so no canned response is skipped because of a shared cache key.
  bytes.writeInt16LE(seed, 44)
  return bytes
}

test("real CLI: an ordinary HTTP 400 on a whole recording at the short-chunk threshold fails permanently and keeps the safe reason", async () => {
  const result = await runCli([{ status: 400, body: { code: "InvalidParameter", message: "Unsupported audio format" } }])
  expect(result.status).toBe(RECOGNITION_PERMANENT_FAILURE_EXIT_CODE)
  expect(result.stdout).toBe("")
  expect(result.stderr).toContain("InvalidParameter")
  expect(result.stderr).toContain("Unsupported audio format")
  expect(result.stderr).not.toContain("test-cli-key")
}, 15_000)

test("real CLI: an unrecognized HTTP 400 on a 1-second whole recording is treated as no speech", async () => {
  const result = await runCli([
    { status: 400, body: { code: "InvalidParameter", message: "Unsupported audio format" } },
  ], 1_000)
  expect(result).toEqual({ status: 0, stdout: "", stderr: "" })
}, 15_000)

test("real CLI: HTTP 403 on the second chunk aborts the recording and the first chunk's text is not delivered", async () => {
  const result = await runCli([
    { status: 200, body: { output: { text: "第一片" } } },
    { status: 403, body: { code: "AccessDenied", message: "Account access denied" } },
    { status: 200, body: { output: { text: "第三片" } } },
  ])
  expect(result.status).toBe(RECOGNITION_PERMANENT_FAILURE_EXIT_CODE)
  expect(result.stdout).toBe("")
  expect(result.stderr).toContain("AccessDenied")
}, 15_000)

test("real CLI: HTTP 429 keeps the rate-limit exit code", async () => {
  const result = await runCli([{ status: 429, body: { code: "Throttling", message: "Try later" } }])
  expect(result.status).toBe(RECOGNITION_RATE_LIMITED_EXIT_CODE)
  expect(result.stdout).toBe("")
  expect(result.stderr).toContain("Throttling")
}, 15_000)

test("real CLI: a 429 on the text retry after OCR truncation exits with 75 and outputs no partial first-pass text", async () => {
  const result = await runCli([
    { status: 200, body: { output: { choices: [{ finish_reason: "length", message: {
      content: [{ ocr_result: { words_info: [{ text: "首轮部分文字" }] } }],
    } }] } } },
    { status: 429, body: { code: "Throttling", message: "Try later" } },
  ], MIN_TRAILING_AUDIO_CHUNK_MS, "ocr")
  expect(result.status).toBe(75)
  expect(result.stdout).toBe("")
  expect(result.stderr).toContain("Throttling")
}, 15_000)

test("real CLI: HTTP 503 takes the ordinary retryable failure exit", async () => {
  const result = await runCli([{ status: 503, body: { code: "ServiceUnavailable", message: "Try later" } }])
  expect(result.status).toBe(1)
  expect(result.stdout).toBe("")
  expect(result.stderr).toContain("ServiceUnavailable")
}, 15_000)

test.each([
  { status: 200, body: { output: { text: "" } } },
  { status: 400, body: { code: "InvalidParameter", message: "The audio is empty. Cause: The input audio is too short, resulting in insufficient sampling points" } },
])("real CLI: a very short whole recording without speech succeeds with empty stdout ($status)", async (response) => {
  const result = await runCli([response], 1_000)
  expect(result).toEqual({ status: 0, stdout: "", stderr: "" })
}, 15_000)

test("real CLI: one permanently failed chunk does not discard the other transcripts and the gap's time range is output", async () => {
  const result = await runCli([
    { status: 200, body: { output: { text: "第一片" } } },
    { status: 400, body: { code: "InvalidParameter", message: "Unsupported audio format" } },
    { status: 200, body: { output: { text: "第三片" } } },
  ], 200)
  expect(result.status).toBe(0)
  expect(JSON.parse(result.stdout)).toEqual({
    protocol: "mirabase.asr-partial.v1",
    asr: { diarization: { status: "disabled" }, segments: [
      { id: "segment-1", start_ms: 0, end_ms: 200, text: "第一片", words: [] },
      { id: "segment-2", start_ms: 400, end_ms: 600, text: "第三片", words: [] },
    ] },
    failed_chunks: [{ start_ms: 200, end_ms: 400 }],
  })
}, 15_000)
