export type ObjectStoreErrorCode =
  | "object_store_unavailable"
  | "upload_invalid"
  | "upload_conflict"
  | "upload_not_found"
  | "upload_expired"
  | "upload_size_mismatch"
  | "upload_media_type_mismatch"
  | "upload_integrity_mismatch"
  | "object_store_request_failed"
  | "object_stream_integrity_mismatch"

export type ObjectStoreErrorDetails = {
  readonly code: ObjectStoreErrorCode
  readonly status: 400 | 404 | 409 | 413 | 415 | 422 | 503
  readonly message: string
  readonly field?: string
  readonly cause?: unknown
}

export class ObjectStoreError extends Error {
  override readonly name: string = "ObjectStoreError"
  readonly code: ObjectStoreErrorCode
  readonly status: ObjectStoreErrorDetails["status"]
  readonly field: string | undefined

  constructor(details: ObjectStoreErrorDetails) {
    super(details.message, details.cause === undefined ? undefined : { cause: details.cause })
    this.code = details.code
    this.status = details.status
    this.field = details.field
  }
}

export class ObjectStoreUnavailableError extends ObjectStoreError {
  override readonly name = "ObjectStoreUnavailableError"

  constructor(message = "object storage is not configured") {
    super({ code: "object_store_unavailable", status: 503, message })
  }
}

export function invalidUpload(message: string, field?: string): ObjectStoreError {
  return new ObjectStoreError({
    code: "upload_invalid",
    status: 422,
    message,
    ...(field === undefined ? {} : { field }),
  })
}

export function uploadTooLarge(message: string): ObjectStoreError {
  return new ObjectStoreError({ code: "upload_invalid", status: 413, message, field: "content_length" })
}

export function uploadConflict(message: string): ObjectStoreError {
  return new ObjectStoreError({ code: "upload_conflict", status: 409, message })
}

export function uploadNotFound(uploadId: string): ObjectStoreError {
  return new ObjectStoreError({
    code: "upload_not_found",
    status: 404,
    message: `upload ${uploadId} was not found`,
  })
}

export function uploadExpired(uploadId: string): ObjectStoreError {
  return new ObjectStoreError({
    code: "upload_expired",
    status: 422,
    message: `upload ${uploadId} has expired`,
  })
}

export function uploadSizeMismatch(expected: number, actual: number): ObjectStoreError {
  return new ObjectStoreError({
    code: "upload_size_mismatch",
    status: 422,
    message: `uploaded object size ${actual} does not match expected size ${expected}`,
    field: "content_length",
  })
}

export function uploadMediaTypeMismatch(expected: string, actual: string): ObjectStoreError {
  return new ObjectStoreError({
    code: "upload_media_type_mismatch",
    status: 415,
    message: `uploaded media type ${actual} does not match expected media type ${expected}`,
    field: "media_type",
  })
}

export function uploadIntegrityMismatch(): ObjectStoreError {
  return new ObjectStoreError({
    code: "upload_integrity_mismatch",
    status: 422,
    message: "uploaded object checksum does not match the expected checksum",
    field: "checksum_sha256",
  })
}

export function objectStoreRequestFailed(cause: unknown): ObjectStoreError {
  return new ObjectStoreError({
    code: "object_store_request_failed",
    status: 503,
    message: "object storage request failed",
    cause,
  })
}

export function objectStreamIntegrityMismatch(): ObjectStoreError {
  return new ObjectStoreError({
    code: "object_stream_integrity_mismatch",
    status: 503,
    message: "object storage stream length did not match immutable metadata",
  })
}
