import { randomUUID } from "node:crypto"
import { createReadStream } from "node:fs"
import { stat } from "node:fs/promises"

import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client, type S3ClientConfig } from "@aws-sdk/client-s3"
import { getSignedUrl } from "@aws-sdk/s3-request-presigner"

import { DiarizationError, type DiarizationSubReason } from "../recognition/diarization-contract.js"
import { s3ConnectionConfigFromEnv, type ObjectStoreEnv } from "./factory.js"
import { validateS3Options } from "./s3-support.js"

export const RECOGNITION_AUDIO_PREFIX = "recognition/asr/"
export const MAX_RECOGNITION_AUDIO_BYTES = 2_000_000_000
const UPLOAD_TIMEOUT_MS = 120_000
// Host commands receive a two-second TERM grace period before process-group SIGKILL.
const CLEANUP_TIMEOUT_MS = 1_000
const MAX_URL_EXPIRY_SECONDS = 3_600

export interface RecognitionAudioStore {
  withAudio<T>(
    filePath: string,
    options: { readonly signal?: AbortSignal; readonly expiresInSeconds: number },
    use: (audioUrl: string) => Promise<T>,
  ): Promise<T>
  close(): void
}

type Dependencies = {
  readonly requestHandler?: S3ClientConfig["requestHandler"]
  readonly warn?: (message: string) => void
}

/** Also bounds credential resolution, which an SDK transport abort alone cannot stop. */
async function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return await new Promise<T>((resolve, reject) => {
    const abort = (): void => reject(signal.reason)
    signal.addEventListener("abort", abort, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort))
    if (signal.aborted) abort()
  })
}

/**
 * CLI-only scratch storage. These keys are never Entry originals or public API object refs.
 * Deployments must expire this prefix through bucket lifecycle rules (including noncurrent
 * versions when versioning is enabled): SIGKILL or provider outage can defeat finally.
 * No public ACL is set; only the short-lived signed GET is sent to the ASR provider.
 */
export function createRecognitionAudioStore(
  env: ObjectStoreEnv = process.env,
  deps: Dependencies = {},
): RecognitionAudioStore | undefined {
  const config = s3ConnectionConfigFromEnv(env)
  if (config === undefined) return undefined
  const audioBucket = env["MIRABASE_ASR_AUDIO_BUCKET"]?.trim()
  if (audioBucket && !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/u.test(audioBucket)) return undefined
  const bucket = audioBucket || config.bucket
  try {
    validateS3Options(config)
    if (config.endpoint !== undefined) {
      const endpoint = new URL(config.endpoint)
      if (endpoint.username !== "" || endpoint.password !== "") return undefined
    }
  } catch {
    return undefined
  }
  const client = new S3Client({
    ...(config.endpoint === undefined ? {} : { endpoint: config.endpoint }),
    region: config.region,
    ...(config.accessKeyId === undefined || config.secretAccessKey === undefined
      ? {}
      : { credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey } }),
    forcePathStyle: config.forcePathStyle ?? config.endpoint !== undefined,
    maxAttempts: 1,
    requestChecksumCalculation: "WHEN_REQUIRED",
    requestHandler: deps.requestHandler ?? { requestTimeout: UPLOAD_TIMEOUT_MS, connectionTimeout: 10_000 },
  })
  const warn = deps.warn ?? ((message: string) => process.stderr.write(`${message}\n`))
  return {
    close: () => client.destroy(),
    async withAudio<T>(filePath: string, options: { readonly signal?: AbortSignal; readonly expiresInSeconds: number }, use: (audioUrl: string) => Promise<T>): Promise<T> {
      if (!Number.isSafeInteger(options.expiresInSeconds) || options.expiresInSeconds < 1 || options.expiresInSeconds > MAX_URL_EXPIRY_SECONDS) {
        throw new Error("Recognition audio URL expiry must be between 1 and 3600 seconds")
      }
      options.signal?.throwIfAborted()
      const info = await stat(filePath)
      if (!info.isFile() || info.size === 0 || info.size > MAX_RECOGNITION_AUDIO_BYTES) {
        throw new Error("Recognition audio file size is invalid")
      }
      const key = `${RECOGNITION_AUDIO_PREFIX}${randomUUID()}.flac`
      const uploadSignal = options.signal === undefined
        ? AbortSignal.timeout(UPLOAD_TIMEOUT_MS)
        : AbortSignal.any([options.signal, AbortSignal.timeout(UPLOAD_TIMEOUT_MS)])
      const body = createReadStream(filePath)
      let versionId: string | undefined
      try {
        let audioUrl: string
        let stage: DiarizationSubReason = "audio_upload"
        try {
          const uploaded = await untilAborted(client.send(new PutObjectCommand({
            Bucket: bucket,
            Key: key,
            Body: body,
            ContentLength: info.size,
            ContentType: "audio/flac",
            CacheControl: "no-store",
          }), { abortSignal: uploadSignal }), uploadSignal)
          versionId = uploaded.VersionId
          stage = "audio_presign"
          audioUrl = await untilAborted(getSignedUrl(client, new GetObjectCommand({
            Bucket: bucket,
            Key: key,
            ...(versionId === undefined ? {} : { VersionId: versionId }),
          }), { expiresIn: options.expiresInSeconds }), uploadSignal)
          stage = "audio_url"
          const parsed = new URL(audioUrl)
          if (parsed.protocol !== "https:" || parsed.username !== "" || parsed.password !== "") throw new Error("invalid URL")
        } catch {
          options.signal?.throwIfAborted()
          throw new DiarizationError(uploadSignal.aborted ? "timeout" : "other", "Recognition audio URL is unavailable", false, stage)
        }
        options.signal?.throwIfAborted()
        const recognition = use(audioUrl)
        return await (options.signal === undefined ? recognition : untilAborted(recognition, options.signal))
      } finally {
        body.destroy()
        // The request may have reached S3 even when upload failed locally. Always try DELETE.
        // Use an independent budget: a cancelled job must still remove its temporary audio.
        const cleanupSignal = AbortSignal.timeout(CLEANUP_TIMEOUT_MS)
        try {
          await untilAborted(client.send(new DeleteObjectCommand({
            Bucket: bucket,
            Key: key,
            ...(versionId === undefined ? {} : { VersionId: versionId }),
          }), { abortSignal: cleanupSignal }), cleanupSignal)
        } catch {
          warn("Mirabase recognition temporary audio cleanup failed; bucket lifecycle expiry is required")
        }
      }
    },
  }
}
