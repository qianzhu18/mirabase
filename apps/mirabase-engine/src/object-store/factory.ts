import type { TenantId } from "../access/auth/model.js"
import { ObjectStoreUnavailableError } from "./errors.js"
import type {
  ObjectStore,
  ObjectStoreAbortMultipartUploadInput,
  ObjectStoreCleanupInput,
  ObjectStoreCleanupResult,
  ObjectStoreCompleteMultipartUploadInput,
  ObjectStoreCompleteUploadInput,
  ObjectStoreCompletedUpload,
  ObjectStoreDeleteUploadInput,
  ObjectStoreInitiateMultipartUploadInput,
  ObjectStoreInitiateUploadInput,
  ObjectStoreMultipartUpload,
  ObjectStoreMultipartPartUrls,
  ObjectStoreResignMultipartUploadPartsInput,
  ObjectStorePutObjectInput,
  ObjectStoreReadObjectInput,
  ObjectStoreStreamObjectInput,
  ObjectStoreObjectStream,
  ObjectStoreDownload,
  ObjectStorePresignDownloadInput,
  ObjectStoreUpload,
  ObjectStoreAbortServerObjectInput,
  ObjectStoreServerObjectInput,
  ObjectStoreServerObjectWriter,
} from "./port.js"
import { createLocalObjectStore } from "./local.js"
import { S3ObjectStore, type S3ObjectStoreOptions } from "./s3.js"
import type { S3ConnectionConfig } from "./s3-support.js"
import { configuredObjectMaxBytes, OBJECT_STORE_MAX_BYTES_ENV } from "./validation.js"

export type ObjectStoreEnv = Readonly<Record<string, string | undefined>>

export class UnavailableObjectStore implements ObjectStore {
  async initiateUpload(_input: ObjectStoreInitiateUploadInput): Promise<ObjectStoreUpload> {
    throw new ObjectStoreUnavailableError()
  }

  async completeUpload(_input: ObjectStoreCompleteUploadInput): Promise<ObjectStoreCompletedUpload> {
    throw new ObjectStoreUnavailableError()
  }

  async deleteUpload(_input: ObjectStoreDeleteUploadInput): Promise<void> {
    throw new ObjectStoreUnavailableError()
  }

  async putObject(_input: ObjectStorePutObjectInput): Promise<string> {
    throw new ObjectStoreUnavailableError()
  }

  objectRefFor(_input: { readonly tenantId: TenantId; readonly objectId: string }): string {
    throw new ObjectStoreUnavailableError()
  }

  async readObject(_input: ObjectStoreReadObjectInput): Promise<Uint8Array> {
    throw new ObjectStoreUnavailableError()
  }

  async streamObject(_input: ObjectStoreStreamObjectInput): Promise<ObjectStoreObjectStream> {
    throw new ObjectStoreUnavailableError()
  }

  async cleanupExpiredUploads(_input?: ObjectStoreCleanupInput): Promise<ObjectStoreCleanupResult> {
    throw new ObjectStoreUnavailableError()
  }

  async initiateMultipartUpload(
    _input: ObjectStoreInitiateMultipartUploadInput,
  ): Promise<ObjectStoreMultipartUpload> {
    throw new ObjectStoreUnavailableError()
  }

  async completeMultipartUpload(
    _input: ObjectStoreCompleteMultipartUploadInput,
  ): Promise<ObjectStoreCompletedUpload> {
    throw new ObjectStoreUnavailableError()
  }

  async resignMultipartUploadParts(_input: ObjectStoreResignMultipartUploadPartsInput): Promise<ObjectStoreMultipartPartUrls> {
    throw new ObjectStoreUnavailableError()
  }

  async abortMultipartUpload(_input: ObjectStoreAbortMultipartUploadInput): Promise<void> {
    throw new ObjectStoreUnavailableError()
  }

  async presignDownload(_input: ObjectStorePresignDownloadInput): Promise<ObjectStoreDownload> {
    throw new ObjectStoreUnavailableError()
  }

  async openServerObjectWriter(_input: ObjectStoreServerObjectInput): Promise<ObjectStoreServerObjectWriter> {
    throw new ObjectStoreUnavailableError()
  }

  async abortServerObject(_input: ObjectStoreAbortServerObjectInput): Promise<void> {
    throw new ObjectStoreUnavailableError()
  }
}

export function createS3ObjectStore(options: S3ObjectStoreOptions): S3ObjectStore {
  return new S3ObjectStore(options)
}

export function createUnavailableObjectStore(): UnavailableObjectStore {
  return new UnavailableObjectStore()
}

/**
 * Returns whether the handle is a real store or the "not configured" placeholder.
 *
 * `createObjectStoreFromEnv` returns a placeholder that throws on every call instead of `undefined`, so downstream code
 * cannot tell the two apart by a null check. The test lives here, next to that class, so callers do not each use
 * `instanceof`.
 */
export function isObjectStoreAvailable(store: ObjectStore): boolean {
  return !(store instanceof UnavailableObjectStore)
}

export const OBJECT_STORE_DRIVER_ENV = "MIRABASE_OBJECT_STORE_DRIVER"
/** The default driver. AWS S3 and S3-compatible self-hosted endpoints share one S3 protocol adapter. */
const SUPPORTED_DRIVER = "s3"
/**
 * Stores objects in a directory of this machine (`local.ts`): no storage service, no TLS, one disk. For single-machine
 * deployments; signed URLs point back at the engine, so it needs the engine's public base URL.
 */
const LOCAL_DRIVER = "local"
/** Directory of the local driver. Required with it: an implicit default would put originals on a container's own disk. */
export const OBJECT_STORE_LOCAL_DIR_ENV = "MIRABASE_OBJECT_STORE_LOCAL_DIR"
/** Shared with `developer-public-url.ts`; spelled here because this module must not import the developer API. */
const PUBLIC_BASE_URL_ENV = "MIRABASE_PUBLIC_BASE_URL"

export function objectStoreDriver(env: ObjectStoreEnv): string {
  const driver = env[OBJECT_STORE_DRIVER_ENV]?.trim().toLowerCase()
  return driver === undefined || driver === "" ? SUPPORTED_DRIVER : driver
}

const OBJECT_STORE_ENDPOINT_ENV = "MIRABASE_OBJECT_STORE_ENDPOINT"
/**
 * Where clients reach the S3 store, when the engine reaches it under another name (a service on a private network). The
 * URLs handed to clients (uploads, `content-url`, export downloads) are signed for this endpoint.
 */
const OBJECT_STORE_PUBLIC_ENDPOINT_ENV = "MIRABASE_OBJECT_STORE_PUBLIC_ENDPOINT"
const OBJECT_STORE_REGION_ENV = "MIRABASE_OBJECT_STORE_REGION"
const OBJECT_STORE_BUCKET_ENV = "MIRABASE_OBJECT_STORE_BUCKET"
const OBJECT_STORE_ACCESS_KEY_ID_ENV = "MIRABASE_OBJECT_STORE_ACCESS_KEY_ID"
const OBJECT_STORE_SECRET_ACCESS_KEY_ENV = "MIRABASE_OBJECT_STORE_SECRET_ACCESS_KEY"
const OBJECT_STORE_FORCE_PATH_STYLE_ENV = "MIRABASE_OBJECT_STORE_FORCE_PATH_STYLE"
/**
 * HMAC secret for object key derivation, unrelated to AWS credentials (see `s3-support.ts`). Required in every driver
 * mode: even with the SDK default credential chain and no static AWS key in the process, key derivation needs a secret
 * that acts as a capability credential.
 */
const OBJECT_STORE_KEY_SECRET_ENV = "MIRABASE_OBJECT_STORE_KEY_SECRET"

/**
 * Explains why the configuration cannot build an object store. Returns variable names only, never values.
 *
 * `createObjectStoreFromEnv` falls back to `UnavailableObjectStore` (upload routes return 503) when configuration is
 * missing, which is right for an engine serving only the legacy surface; the cloud assembly must refuse at startup and
 * needs to say what is missing.
 *
 * The retired `MIRABASE_R2_*` names are not read at all. A deployment that sets only those is reported as missing
 * variables: fail closed rather than silently treat old variables as new.
 */
export function objectStoreConfigProblem(env: ObjectStoreEnv): string | undefined {
  const driver = objectStoreDriver(env)
  if (driver === LOCAL_DRIVER) return localConfigProblem(env)
  if (driver !== SUPPORTED_DRIVER) {
    return `${OBJECT_STORE_DRIVER_ENV}=${driver} is not a supported driver (${SUPPORTED_DRIVER} and ${LOCAL_DRIVER} are implemented; `
      + `the old r2 driver name and the MIRABASE_R2_* variables are retired; use ${OBJECT_STORE_DRIVER_ENV}=${SUPPORTED_DRIVER} `
      + `with the MIRABASE_OBJECT_STORE_* variables)`
  }
  const missing: string[] = []
  if (trimmedEnv(env, OBJECT_STORE_BUCKET_ENV) === undefined) missing.push(OBJECT_STORE_BUCKET_ENV)
  if (trimmedEnv(env, OBJECT_STORE_REGION_ENV) === undefined) missing.push(OBJECT_STORE_REGION_ENV)
  if (trimmedEnv(env, OBJECT_STORE_KEY_SECRET_ENV) === undefined) missing.push(OBJECT_STORE_KEY_SECRET_ENV)
  const accessKeyId = trimmedEnv(env, OBJECT_STORE_ACCESS_KEY_ID_ENV)
  const secretAccessKey = trimmedEnv(env, OBJECT_STORE_SECRET_ACCESS_KEY_ENV)
  if ((accessKeyId === undefined) !== (secretAccessKey === undefined)) {
    // Half a static credential pair: both variables must be set together, or assembly must refuse (see s3-support.ts).
    missing.push(accessKeyId === undefined ? OBJECT_STORE_ACCESS_KEY_ID_ENV : OBJECT_STORE_SECRET_ACCESS_KEY_ENV)
  }
  const region = trimmedEnv(env, OBJECT_STORE_REGION_ENV)
  if (region !== undefined && region.toLowerCase() === "auto") {
    missing.push(`${OBJECT_STORE_REGION_ENV} (must be an explicit region, S3 has no "auto" region)`)
  }
  if (trimmedEnv(env, OBJECT_STORE_MAX_BYTES_ENV) !== undefined && configuredObjectMaxBytes(env) === undefined) {
    missing.push(`${OBJECT_STORE_MAX_BYTES_ENV} (must be a positive integer number of bytes)`)
  }
  return missing.length === 0 ? undefined : `missing object storage configuration: ${missing.join("; ")}`
}

function localConfigProblem(env: ObjectStoreEnv): string | undefined {
  const missing: string[] = []
  if (trimmedEnv(env, OBJECT_STORE_LOCAL_DIR_ENV) === undefined) missing.push(OBJECT_STORE_LOCAL_DIR_ENV)
  if (trimmedEnv(env, OBJECT_STORE_KEY_SECRET_ENV) === undefined) missing.push(OBJECT_STORE_KEY_SECRET_ENV)
  const publicBaseUrl = trimmedEnv(env, PUBLIC_BASE_URL_ENV)
  if (publicBaseUrl === undefined) {
    missing.push(`${PUBLIC_BASE_URL_ENV} (the ${LOCAL_DRIVER} driver serves signed upload and download URLs from the engine itself)`)
  } else if (!/^https?:\/\/[^/?#@]+(\/[^?#]*)?$/u.test(publicBaseUrl)) {
    missing.push(`${PUBLIC_BASE_URL_ENV} (must be an absolute http(s) URL without credentials, query or fragment)`)
  }
  if (trimmedEnv(env, OBJECT_STORE_MAX_BYTES_ENV) !== undefined && configuredObjectMaxBytes(env) === undefined) {
    missing.push(`${OBJECT_STORE_MAX_BYTES_ENV} (must be a positive integer number of bytes)`)
  }
  return missing.length === 0 ? undefined : `missing object storage configuration: ${missing.join("; ")}`
}

export function createObjectStoreFromEnv(env: ObjectStoreEnv = process.env): ObjectStore {
  if (objectStoreDriver(env) === LOCAL_DRIVER) {
    if (localConfigProblem(env) !== undefined) return createUnavailableObjectStore()
    const maxBytes = configuredObjectMaxBytes(env)
    return createLocalObjectStore({
      root: trimmedEnv(env, OBJECT_STORE_LOCAL_DIR_ENV) ?? "",
      keySecret: trimmedEnv(env, OBJECT_STORE_KEY_SECRET_ENV) ?? "",
      publicBaseUrl: trimmedEnv(env, PUBLIC_BASE_URL_ENV) ?? "",
      ...(maxBytes === undefined ? {} : { maxBytes }),
    })
  }
  const options = s3ConnectionConfigFromEnv(env)
  if (options === undefined) return createUnavailableObjectStore()
  const maxBytes = configuredObjectMaxBytes(env)
  const publicEndpoint = trimmedEnv(env, OBJECT_STORE_PUBLIC_ENDPOINT_ENV)
  return createS3ObjectStore({
    ...options,
    ...(maxBytes === undefined ? {} : { maxBytes }),
    ...(publicEndpoint === undefined ? {} : { publicEndpoint }),
  })
}

/** Shared by the durable object store and the isolated recognition host command. */
export function s3ConnectionConfigFromEnv(env: ObjectStoreEnv): S3ConnectionConfig | undefined {
  if (objectStoreDriver(env) !== SUPPORTED_DRIVER) return undefined
  if (objectStoreConfigProblem(env) !== undefined) return undefined
  const bucket = trimmedEnv(env, OBJECT_STORE_BUCKET_ENV)
  const region = trimmedEnv(env, OBJECT_STORE_REGION_ENV)
  const keySecret = trimmedEnv(env, OBJECT_STORE_KEY_SECRET_ENV)
  // The check above already guarantees all three are present; this only narrows `undefined` out of the types.
  if (bucket === undefined || region === undefined || keySecret === undefined) {
    return undefined
  }
  const endpoint = trimmedEnv(env, OBJECT_STORE_ENDPOINT_ENV)
  const accessKeyId = trimmedEnv(env, OBJECT_STORE_ACCESS_KEY_ID_ENV)
  const secretAccessKey = trimmedEnv(env, OBJECT_STORE_SECRET_ACCESS_KEY_ENV)
  const forcePathStyleRaw = trimmedEnv(env, OBJECT_STORE_FORCE_PATH_STYLE_ENV)?.toLowerCase()
  return {
    bucket,
    region,
    keySecret,
    ...(endpoint === undefined ? {} : { endpoint }),
    ...(accessKeyId === undefined ? {} : { accessKeyId }),
    ...(secretAccessKey === undefined ? {} : { secretAccessKey }),
    ...(forcePathStyleRaw === undefined ? {} : { forcePathStyle: forcePathStyleRaw === "true" }),
  }
}

function trimmedEnv(env: ObjectStoreEnv, name: string): string | undefined {
  const value = env[name]?.trim()
  return value === undefined || value.length === 0 ? undefined : value
}
