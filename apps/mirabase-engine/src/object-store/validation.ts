import { createHash } from "node:crypto"

import type { ObjectStoreInitiateUploadInput, ObjectStoreResignMultipartUploadPartsInput } from "./port.js"
import {
  invalidUpload,
  uploadIntegrityMismatch,
  uploadMediaTypeMismatch,
  uploadSizeMismatch,
  uploadTooLarge,
  uploadExpired,
} from "./errors.js"

export const DEFAULT_OBJECT_STORE_MAX_BYTES = 100 * 1024 * 1024
/**
 * Per-file limit in bytes for non-video files. Unset means the default above. Video has its own {@link
 * MAX_VIDEO_UPLOAD_BYTES}, which this can only tighten.
 */
export const OBJECT_STORE_MAX_BYTES_ENV = "MIRABASE_OBJECT_STORE_MAX_BYTES"
/** Size limit for direct video upload. Other files keep 100 MiB; explicit configuration can tighten further. */
export const MAX_VIDEO_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024
export const DEFAULT_OBJECT_STORE_EXPIRY_SECONDS = 600
export const MAX_OBJECT_STORE_EXPIRY_SECONDS = 900

/**
 * Boundary between single PUT and multipart upload. Objects below it must use `initiateUpload`: a multipart session has
 * a cost (a `CreateMultipartUploadCommand` round trip and merge latency at completion) that small objects do not repay.
 * The S3 minimum part size is 5 MB (except the last part); 16 MB leaves ample margin.
 */
export const MULTIPART_THRESHOLD_BYTES = 16 * 1024 * 1024
/** Part size. S3 allows at most 10,000 parts per upload; at this size a 100 MB object needs 7. */
export const MULTIPART_PART_SIZE_BYTES = 16 * 1024 * 1024
/**
 * Part size for large server-written objects (export archives). S3 requires at least 5 MiB for every part but the last;
 * 8 MiB gives 512 parts for a 4 GiB archive.
 */
export const SERVER_OBJECT_PART_BYTES = 8 * 1024 * 1024
/** Hard limit of the S3 protocol. */
export const MAX_MULTIPART_PARTS = 10_000
/** One re-sign covers at most the 128 parts of a 2 GiB video. */
export const MAX_MULTIPART_RESIGN_PARTS = 128

export function validateResignMultipartUploadInput(
  input: ObjectStoreResignMultipartUploadPartsInput,
  options: ObjectStoreValidationOptions,
): { readonly mediaType: string; readonly contentLength: number } {
  const expected = validateMultipartUploadInput(input, options)
  const count = multipartPartCount(expected.contentLength, MULTIPART_PART_SIZE_BYTES)
  if (input.partNumbers.length === 0 || input.partNumbers.length > MAX_MULTIPART_RESIGN_PARTS
    || new Set(input.partNumbers).size !== input.partNumbers.length
    || input.partNumbers.some((part) => !Number.isSafeInteger(part) || part < 1 || part > count)) {
    throw invalidUpload(`part_numbers must contain 1 to ${MAX_MULTIPART_RESIGN_PARTS} distinct parts within this upload`, "part_numbers")
  }
  if (input.multipartUploadId.trim().length === 0 || input.multipartUploadId.length > 1_024) {
    throw invalidUpload("multipart_upload_id is invalid", "multipart_upload_id")
  }
  return expected
}

/**
 * Rounds the signing lifetime down to whole seconds; rejects when less than a second remains, because the session must
 * not be extended to reach a minimum TTL.
 */
export function multipartSigningExpiry(seconds: number, now: Date, deadline?: Date): number {
  const ttl = validateExpirySeconds(seconds)
  if (deadline === undefined) return ttl
  const remaining = Math.floor((deadline.getTime() - now.getTime()) / 1_000)
  if (!Number.isFinite(remaining) || remaining < 1) throw uploadExpired("multipart session")
  return Math.min(ttl, remaining)
}

export type ObjectStoreValidationOptions = {
  readonly maxBytes?: number
  readonly allowedMediaTypes?: readonly string[]
}

export type ValidatedUpload = {
  readonly mediaType: string
  readonly contentLength: number
  readonly checksumSha256: string | undefined
}

export function validateUploadInput(
  input: ObjectStoreInitiateUploadInput,
  options: ObjectStoreValidationOptions,
): ValidatedUpload {
  validateIdentity(input.tenantId, "tenant_id")
  validateIdentity(input.principalId, "principal_id")
  validateUploadId(input.uploadId)
  validateFileName(input.fileName)
  const mediaType = normalizeMediaType(input.mediaType)
  const contentLength = validateContentLength(input.contentLength, uploadByteLimit(input.fileName, mediaType, options.maxBytes))
  const checksumSha256 = validateChecksum(input.checksumSha256)
  if (options.allowedMediaTypes !== undefined && !options.allowedMediaTypes.includes(mediaType)) {
    throw invalidUpload(`media type ${mediaType} is not allowed`, "media_type")
  }
  return { mediaType, contentLength, checksumSha256 }
}

/**
 * Validates a multipart upload initiation. It takes no checksum: the multipart path does not promise a whole-object
 * SHA-256 (see `S3ObjectStore.completeMultipartUpload`), so accepting one would promise something that cannot be
 * delivered.
 */
export function validateMultipartUploadInput(
  input: {
    readonly tenantId: string
    readonly principalId: string
    readonly uploadId: string
    readonly fileName: string
    readonly mediaType: string
    readonly contentLength: number
  },
  options: ObjectStoreValidationOptions,
): { readonly mediaType: string; readonly contentLength: number } {
  validateIdentity(input.tenantId, "tenant_id")
  validateIdentity(input.principalId, "principal_id")
  validateUploadId(input.uploadId)
  validateFileName(input.fileName)
  const mediaType = normalizeMediaType(input.mediaType)
  const contentLength = validateContentLength(input.contentLength, uploadByteLimit(input.fileName, mediaType, options.maxBytes))
  if (options.allowedMediaTypes !== undefined && !options.allowedMediaTypes.includes(mediaType)) {
    throw invalidUpload(`media type ${mediaType} is not allowed`, "media_type")
  }
  if (contentLength <= MULTIPART_THRESHOLD_BYTES) {
    throw invalidUpload(
      `content_length must exceed ${MULTIPART_THRESHOLD_BYTES} bytes to use multipart upload; use initiateUpload instead`,
      "content_length",
    )
  }
  return { mediaType, contentLength }
}

/**
 * Returns the number of parts for the total length at the given part size. More than the S3 limit of 10,000 is a
 * configuration or caller error.
 */
export function multipartPartCount(contentLength: number, partSizeBytes: number): number {
  const partCount = Math.ceil(contentLength / partSizeBytes)
  if (partCount > MAX_MULTIPART_PARTS) {
    throw uploadTooLarge(`content_length requires more than ${MAX_MULTIPART_PARTS} parts at the configured part size`)
  }
  return partCount
}

/**
 * Returns the byte length of part `partNumber` (1-based): every part is full except the last, which takes the
 * remainder. It is signed into each part's presigned URL so the provider rejects extra bytes at PUT time.
 */
export function multipartPartLength(contentLength: number, partSizeBytes: number, partNumber: number): number {
  const partCount = multipartPartCount(contentLength, partSizeBytes)
  return partNumber === partCount ? contentLength - partSizeBytes * (partCount - 1) : partSizeBytes
}

export function validateCompleteInput(
  expectedMediaType: string,
  expectedContentLength: number,
  expectedChecksumSha256: string | undefined,
  options: ObjectStoreValidationOptions,
): ValidatedUpload {
  const mediaType = normalizeMediaType(expectedMediaType)
  const contentLength = validateContentLength(expectedContentLength, uploadByteLimit("", mediaType, options.maxBytes))
  const checksumSha256 = validateChecksum(expectedChecksumSha256)
  if (options.allowedMediaTypes !== undefined && !options.allowedMediaTypes.includes(mediaType)) {
    throw invalidUpload(`media type ${mediaType} is not allowed`, "media_type")
  }
  return { mediaType, contentLength, checksumSha256 }
}

export function validateUploadedBytes(
  bytes: Uint8Array,
  expected: ValidatedUpload,
  actualMediaType: string,
): string {
  if (bytes.byteLength !== expected.contentLength) {
    throw uploadSizeMismatch(expected.contentLength, bytes.byteLength)
  }
  if (normalizeMediaType(actualMediaType) !== expected.mediaType) {
    throw uploadMediaTypeMismatch(expected.mediaType, normalizeMediaType(actualMediaType))
  }
  const checksumSha256 = checksumForBytes(bytes)
  if (expected.checksumSha256 !== undefined && checksumSha256 !== expected.checksumSha256) {
    throw uploadIntegrityMismatch()
  }
  return checksumSha256
}

export function requiredUploadHeaders(expected: ValidatedUpload): Readonly<Record<string, string>> {
  return {
    "content-length": String(expected.contentLength),
    "content-type": expected.mediaType,
    ...(expected.checksumSha256 === undefined
      ? {}
      : { "x-amz-checksum-sha256": expected.checksumSha256 }),
  }
}

export function assertSameExpected(left: ValidatedUpload, right: ValidatedUpload): void {
  if (left.contentLength !== right.contentLength) {
    throw invalidUpload("completion content_length differs from initiation", "content_length")
  }
  if (left.mediaType !== right.mediaType) {
    throw invalidUpload("completion media_type differs from initiation", "media_type")
  }
  if (left.checksumSha256 !== right.checksumSha256) {
    throw invalidUpload("completion checksum differs from initiation", "checksum_sha256")
  }
}

export function checksumForBytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("base64")
}

export function normalizeMediaType(mediaType: string): string {
  const normalized = mediaType.trim().toLowerCase().split(";", 1)[0]?.trim()
  if (normalized === undefined || !/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(normalized)) {
    throw invalidUpload("media_type must be a valid MIME type", "media_type")
  }
  return normalized
}

export function validateContentLength(contentLength: number, maxBytes = DEFAULT_OBJECT_STORE_MAX_BYTES): number {
  if (!Number.isSafeInteger(contentLength) || contentLength <= 0) {
    throw invalidUpload("content_length must be a positive integer", "content_length")
  }
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw invalidUpload("object store max bytes is invalid", "content_length")
  }
  if (contentLength > maxBytes) {
    throw uploadTooLarge(`content_length exceeds the ${maxBytes}-byte upload limit`)
  }
  return contentLength
}

/**
 * Unset or invalid both yield `undefined`. Invalid values are rejected at startup by `objectStoreConfigProblem`; this
 * does not throw because the request path reads it too.
 */
export function configuredObjectMaxBytes(env: Readonly<Record<string, string | undefined>>): number | undefined {
  const raw = env[OBJECT_STORE_MAX_BYTES_ENV]?.trim()
  if (raw === undefined || !/^[1-9][0-9]*$/.test(raw)) return undefined
  const value = Number(raw)
  return Number.isSafeInteger(value) ? value : undefined
}

/** The limit depends on MIME only; a file extension cannot raise non-video content to the video limit. */
export function uploadByteLimit(_fileName: string, mediaType: string, configuredMax?: number): number {
  const video = mediaType.trim().toLowerCase().split(";", 1)[0]?.trim().startsWith("video/") === true
  const limit = video ? MAX_VIDEO_UPLOAD_BYTES : DEFAULT_OBJECT_STORE_MAX_BYTES
  return video ? Math.min(configuredMax ?? limit, limit) : configuredMax ?? limit
}

/**
 * Limit for reading originals. Writes follow the configuration, reads only widen: after the limit is lowered, files
 * accepted under the default limit must still be readable.
 */
export function originalByteLimit(
  fileName: string,
  mediaType: string,
  env: Readonly<Record<string, string | undefined>>,
): number {
  return Math.max(uploadByteLimit(fileName, mediaType), uploadByteLimit(fileName, mediaType, configuredObjectMaxBytes(env)))
}

export function validateExpirySeconds(seconds: number): number {
  if (!Number.isSafeInteger(seconds) || seconds <= 0 || seconds > MAX_OBJECT_STORE_EXPIRY_SECONDS) {
    throw invalidUpload(`expires_in_seconds must be between 1 and ${MAX_OBJECT_STORE_EXPIRY_SECONDS}`)
  }
  return seconds
}

export function validateCleanupLimit(limit: number): number {
  if (!Number.isSafeInteger(limit) || limit <= 0) {
    throw invalidUpload("cleanup limit must be a positive integer")
  }
  return limit
}

function validateIdentity(value: string, field: string): void {
  if (value.trim().length === 0 || value.length > 256) {
    throw invalidUpload(`${field} is required`, field)
  }
}

function validateUploadId(uploadId: string): void {
  if (uploadId.trim().length === 0 || uploadId.length > 256 || /[\u0000\r\n]/.test(uploadId)) {
    throw invalidUpload("upload_id is invalid", "upload_id")
  }
}

function validateFileName(fileName: string): void {
  if (fileName.trim().length === 0 || fileName.length > 512 || /[\u0000\r\n]/.test(fileName)) {
    throw invalidUpload("file_name is invalid", "file_name")
  }
}

function validateChecksum(checksumSha256: string | undefined): string | undefined {
  if (checksumSha256 === undefined) return undefined
  if (!/^[A-Za-z0-9+/]{43}=$/.test(checksumSha256)) {
    throw invalidUpload("checksum_sha256 must be a base64 SHA-256 digest", "checksum_sha256")
  }
  return checksumSha256
}
