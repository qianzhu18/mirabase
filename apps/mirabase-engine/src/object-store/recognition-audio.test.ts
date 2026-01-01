import { mkdtemp, rm, truncate, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { HttpResponse } from "@smithy/protocol-http"
import * as presigner from "@aws-sdk/s3-request-presigner"
import type { HttpHandlerOptions, HttpRequest } from "@smithy/types"
import { afterEach, beforeEach, expect, test, vi } from "vitest"

import { createRecognitionAudioStore, MAX_RECOGNITION_AUDIO_BYTES } from "./recognition-audio.js"

vi.mock("@aws-sdk/s3-request-presigner", async (importOriginal) => {
  const actual = await importOriginal<typeof presigner>()
  return { ...actual, getSignedUrl: vi.fn(actual.getSignedUrl) }
})

const ENV = {
  MIRABASE_OBJECT_STORE_BUCKET: "example-bucket",
  MIRABASE_OBJECT_STORE_REGION: "ap-southeast-1",
  MIRABASE_OBJECT_STORE_KEY_SECRET: "key-derivation-secret",
  MIRABASE_OBJECT_STORE_ACCESS_KEY_ID: "test-access",
  MIRABASE_OBJECT_STORE_SECRET_ACCESS_KEY: "test-secret",
} as const

let directory: string
let path: string
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "recognition-audio-test-"))
  path = join(directory, "normalized.flac")
  await writeFile(path, Buffer.from("fLaC test audio"))
})
afterEach(async () => {
  vi.restoreAllMocks()
  await rm(directory, { recursive: true, force: true })
})

type Transport = {
  handle: (request: HttpRequest, options?: HttpHandlerOptions) => Promise<{ response: HttpResponse }>
}

function transport(
  calls: HttpRequest[],
  respond: (request: HttpRequest, options?: HttpHandlerOptions) => Promise<HttpResponse> = async () => new HttpResponse({ statusCode: 200 }),
): Transport {
  return { async handle(request, options) {
    calls.push(request)
    if (request.method === "PUT") {
      // The real transport consumes the stream. Keep that property in the double.
      for await (const _chunk of request.body as AsyncIterable<Uint8Array>) { /* consume */ }
    }
    return { response: await respond(request, options) }
  } }
}

test.each([undefined, "", " \t\n "])("unset or blank audio bucket (%j) keeps primary storage and exact-version cleanup", async (audioBucket) => {
  const calls: HttpRequest[] = []
  const store = createRecognitionAudioStore({ ...ENV, MIRABASE_ASR_AUDIO_BUCKET: audioBucket }, { requestHandler: transport(calls, async (request) => new HttpResponse({
    statusCode: 200,
    headers: request.method === "PUT" ? { "x-amz-version-id": "version-1" } : {},
  })) })!
  try {
    const result = await store.withAudio(path, { expiresInSeconds: 300 }, async (audioUrl) => {
      expect(calls.map((call) => call.method)).toEqual(["PUT"])
      const url = new URL(audioUrl)
      expect(url.protocol).toBe("https:")
      expect(url.hostname).toBe("example-bucket.s3.ap-southeast-1.amazonaws.com")
      expect(url.pathname).toMatch(/^\/recognition\/asr\/[a-f0-9-]+\.flac$/u)
      expect(url.searchParams.get("X-Amz-Expires")).toBe("300")
      expect(url.searchParams.get("X-Amz-Signature")).toMatch(/^[a-f0-9]{64}$/u)
      expect(url.searchParams.get("versionId")).toBe("version-1")
      return "transcript"
    })
    expect(result).toBe("transcript")
    expect(calls.map((call) => call.method)).toEqual(["PUT", "DELETE"])
    expect(calls.map((call) => call.hostname)).toEqual([
      "example-bucket.s3.ap-southeast-1.amazonaws.com",
      "example-bucket.s3.ap-southeast-1.amazonaws.com",
    ])
    expect(calls[0]!.headers["content-type"]).toBe("audio/flac")
    expect(calls[0]!.headers["content-length"]).toBe("15")
    expect(calls[0]!.headers["x-amz-acl"]).toBeUndefined()
    expect(calls[1]!.path).toBe(calls[0]!.path)
    expect(calls[1]!.query?.["versionId"]).toBe("version-1")
  } finally { store.close() }
})

test.each(["example-asr-bucket", " \texample-asr-bucket\n "])("dedicated audio bucket (%j) is used for PUT, signed GET and unversioned DELETE", async (audioBucket) => {
  const calls: HttpRequest[] = []
  const store = createRecognitionAudioStore({ ...ENV, MIRABASE_ASR_AUDIO_BUCKET: audioBucket }, { requestHandler: transport(calls) })!
  try {
    await store.withAudio(path, { expiresInSeconds: 60 }, async (audioUrl) => {
      const url = new URL(audioUrl)
      expect(url.hostname).toBe("example-asr-bucket.s3.ap-southeast-1.amazonaws.com")
      expect(url.pathname).toMatch(/^\/recognition\/asr\/[a-f0-9-]+\.flac$/u)
      expect(url.pathname).toBe(calls[0]!.path)
      expect(url.searchParams.has("versionId")).toBe(false)
      expect(url.searchParams.get("X-Amz-Signature")).toMatch(/^[a-f0-9]{64}$/u)
      return "transcript"
    })
    expect(calls.map((call) => call.method)).toEqual(["PUT", "DELETE"])
    expect(calls.map((call) => call.hostname)).toEqual([
      "example-asr-bucket.s3.ap-southeast-1.amazonaws.com",
      "example-asr-bucket.s3.ap-southeast-1.amazonaws.com",
    ])
    expect(calls[1]!.path).toBe(calls[0]!.path)
    expect(calls[1]!.query).not.toHaveProperty("versionId")
  } finally { store.close() }
})

test.each([
  "ab",
  "a".repeat(64),
  "Mirabase-asr",
  "mirabase_asr",
  ".mirabase-asr",
  "mirabase-asr.",
  "-mirabase-asr",
  "mirabase-asr-",
  "mirabase/asr",
  "mirabase asr",
  "mirabase\nasr",
])("invalid dedicated audio bucket (%j) is unavailable", (audioBucket) => {
  expect(createRecognitionAudioStore({ ...ENV, MIRABASE_ASR_AUDIO_BUCKET: audioBucket })).toBeUndefined()
})

test("cleanup also runs after transcription fails without replacing its error", async () => {
  const calls: HttpRequest[] = []
  const store = createRecognitionAudioStore(ENV, { requestHandler: transport(calls) })!
  const failure = new Error("transcription failed")
  try {
    await expect(store.withAudio(path, { expiresInSeconds: 60 }, async () => { throw failure })).rejects.toBe(failure)
    expect(calls.map((call) => call.method)).toEqual(["PUT", "DELETE"])
  } finally { store.close() }
})

test("ambiguous upload failure still deletes and hides SDK diagnostics", async () => {
  const calls: HttpRequest[] = []
  const use = vi.fn()
  const store = createRecognitionAudioStore(ENV, { requestHandler: transport(calls, async (request) => {
    if (request.method === "PUT") throw new Error("secret signed URL or SDK credentials")
    return new HttpResponse({ statusCode: 200 })
  }) })!
  try {
    await expect(store.withAudio(path, { expiresInSeconds: 60 }, use)).rejects.toMatchObject({
      message: "Recognition audio URL is unavailable", reason: "other", diagnostic: { sub_reason: "audio_upload" },
    })
    expect(use).not.toHaveBeenCalled()
    expect(calls.map((call) => call.method)).toEqual(["PUT", "DELETE"])
  } finally { store.close() }
})

test.each(["presign", "invalid URL"])("%s failure identifies the stage and still cleans up without leaking private data", async (stage) => {
  const sign = vi.mocked(presigner.getSignedUrl)
  if (stage === "presign") sign.mockRejectedValueOnce(new Error("private transcript https://signed.example.test/?secret=credentials"))
  else sign.mockResolvedValueOnce("http://signed.example.test/?secret=credentials")
  const calls: HttpRequest[] = []
  const use = vi.fn()
  const store = createRecognitionAudioStore(ENV, { requestHandler: transport(calls) })!
  try {
    const error: unknown = await store.withAudio(path, { expiresInSeconds: 60 }, use).catch((caught: unknown) => caught)
    expect(error).toMatchObject({ reason: "other", diagnostic: { sub_reason: stage === "presign" ? "audio_presign" : "audio_url" } })
    expect(String(error)).toBe("Error: Recognition audio URL is unavailable")
    expect(error).not.toHaveProperty("cause")
    expect(use).not.toHaveBeenCalled()
    expect(calls.map(call => call.method)).toEqual(["PUT", "DELETE"])
  } finally { store.close() }
})

test("abort during upload stops use and cleans with a fresh uncancelled signal", async () => {
  const controller = new AbortController()
  const calls: HttpRequest[] = []
  const use = vi.fn()
  const reason = new Error("job cancelled")
  const store = createRecognitionAudioStore(ENV, { requestHandler: transport(calls, async (request, options) => {
    if (request.method === "PUT") controller.abort(reason)
    else expect(options?.abortSignal?.aborted).toBe(false)
    return new HttpResponse({ statusCode: 200 })
  }) })!
  try {
    await expect(store.withAudio(path, { signal: controller.signal, expiresInSeconds: 60 }, use)).rejects.toBe(reason)
    expect(use).not.toHaveBeenCalled()
    expect(calls.map((call) => call.method)).toEqual(["PUT", "DELETE"])
  } finally { store.close() }
})

test("abort while consuming the URL still removes temporary audio", async () => {
  const controller = new AbortController()
  const calls: HttpRequest[] = []
  const store = createRecognitionAudioStore(ENV, { requestHandler: transport(calls) })!
  try {
    await expect(store.withAudio(path, { signal: controller.signal, expiresInSeconds: 60 }, async () => {
      controller.abort()
      return await new Promise<never>(() => {})
    })).rejects.toMatchObject({ name: "AbortError" })
    expect(calls.map((call) => call.method)).toEqual(["PUT", "DELETE"])
  } finally { store.close() }
})

test("cleanup failures never lose a transcript or leak provider errors", async () => {
  const calls: HttpRequest[] = []
  const warn = vi.fn()
  const store = createRecognitionAudioStore(ENV, { warn, requestHandler: transport(calls, async (request) => {
    if (request.method === "DELETE") throw new Error("secret credentials")
    return new HttpResponse({ statusCode: 200 })
  }) })!
  try {
    await expect(store.withAudio(path, { expiresInSeconds: 60 }, async () => "words")).resolves.toBe("words")
    expect(warn).toHaveBeenCalledExactlyOnceWith("Mirabase recognition temporary audio cleanup failed; bucket lifecycle expiry is required")
  } finally { store.close() }
})

test.each([
  {},
  { ...ENV, MIRABASE_OBJECT_STORE_DRIVER: "r2" },
  { ...ENV, MIRABASE_OBJECT_STORE_REGION: "auto" },
  { ...ENV, MIRABASE_OBJECT_STORE_ACCESS_KEY_ID: "" },
  { ...ENV, MIRABASE_OBJECT_STORE_ENDPOINT: "http://private.example.com" },
  { ...ENV, MIRABASE_OBJECT_STORE_ENDPOINT: "https://user:password@example.com" },
])("missing or invalid Core storage configuration is unavailable", (env) => {
  expect(createRecognitionAudioStore(env)).toBeUndefined()
})

test.each([undefined, "mirabase.asr-1", "asr", "a".repeat(63)])("custom S3 endpoints retain the Core path-style default with audio bucket %j", async (audioBucket) => {
  const calls: HttpRequest[] = []
  const store = createRecognitionAudioStore({ ...ENV, MIRABASE_OBJECT_STORE_ENDPOINT: "https://s3.example.com", MIRABASE_ASR_AUDIO_BUCKET: audioBucket }, { requestHandler: transport(calls) })!
  try {
    await store.withAudio(path, { expiresInSeconds: 60 }, async (url) => {
      expect(new URL(url).hostname).toBe("s3.example.com")
      expect(new URL(url).pathname.startsWith(`/${audioBucket ?? ENV.MIRABASE_OBJECT_STORE_BUCKET}/recognition/asr/`)).toBe(true)
    })
  } finally { store.close() }
})

test("Core IAM-role configuration does not require static credentials", () => {
  const store = createRecognitionAudioStore({ ...ENV, MIRABASE_OBJECT_STORE_ACCESS_KEY_ID: "", MIRABASE_OBJECT_STORE_SECRET_ACCESS_KEY: "" })
  expect(store).toBeDefined()
  store?.close()
})

test("a stalled cleanup is bounded and preserves the completed transcript", async () => {
  const calls: HttpRequest[] = []
  const warn = vi.fn()
  const store = createRecognitionAudioStore(ENV, { warn, requestHandler: transport(calls, async (request) => {
    if (request.method === "DELETE") return await new Promise<HttpResponse>(() => {})
    return new HttpResponse({ statusCode: 200 })
  }) })!
  const start = Date.now()
  try {
    await expect(store.withAudio(path, { expiresInSeconds: 60 }, async () => "words")).resolves.toBe("words")
    expect(Date.now() - start).toBeLessThan(2000)
    expect(warn).toHaveBeenCalledOnce()
  } finally { store.close() }
})

test.each([0, -1, 3601, 1.2, Number.NaN])("rejects invalid expiry %s before upload", async (expiresInSeconds) => {
  const calls: HttpRequest[] = []
  const store = createRecognitionAudioStore(ENV, { requestHandler: transport(calls) })!
  try {
    await expect(store.withAudio(path, { expiresInSeconds }, vi.fn())).rejects.toThrow("expiry")
    expect(calls).toEqual([])
  } finally { store.close() }
})

test.each([0, MAX_RECOGNITION_AUDIO_BYTES + 1])("rejects invalid normalized file size %s before upload", async (size) => {
  await truncate(path, size)
  const calls: HttpRequest[] = []
  const store = createRecognitionAudioStore(ENV, { requestHandler: transport(calls) })!
  try {
    await expect(store.withAudio(path, { expiresInSeconds: 60 }, vi.fn())).rejects.toThrow("size is invalid")
    expect(calls).toEqual([])
  } finally { store.close() }
})
