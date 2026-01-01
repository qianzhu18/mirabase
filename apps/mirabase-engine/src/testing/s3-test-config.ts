import { readFileSync } from "node:fs"
import { request as httpsRequest } from "node:https"
import { resolve } from "node:path"

import type { S3ClientConfig } from "@aws-sdk/client-s3"

import { TenantIdSchema } from "../access/auth/model.js"
import { createS3ObjectStore, type S3ObjectStore, type S3ObjectStoreOptions } from "../object-store/index.js"

/**
 * Test infrastructure for a real MinIO instance.
 *
 * This directory is test-only: `tsconfig.json` excludes `src/testing/**` from the production build.
 *
 * The adapter is tested against a real instance because its value lies in wire-protocol details that a hand-written
 * simulator would only assume: the SigV4 credential scope, the UploadId and ETag round trip of multipart uploads,
 * whether PUT enforces the checksum header, and whether another tenant's prefix is unaddressable.
 */

/**
 * Address of the test instance. Defaults to the port in `docker-compose.object-store-test.yml`, deliberately not 9000,
 * where another S3-compatible instance on the host may be running. HTTPS is required by the adapter (see
 * `s3-support.ts`); `scripts/dev-certs.sh` generates the certificate.
 */
export const TEST_S3_ENDPOINT = process.env["MIRABASE_TEST_S3_ENDPOINT"]?.trim() || "https://127.0.0.1:19100"
export const TEST_S3_BUCKET = "mirabase-test"
export const TEST_S3_REGION = "us-east-1"
export const TEST_S3_ACCESS_KEY_ID = "minioadmin"
export const TEST_S3_SECRET_ACCESS_KEY = "minioadmin"
/** HMAC secret for object key derivation, unrelated to the MinIO credentials above. See `s3-support.ts`. */
export const TEST_S3_KEY_SECRET = "s3-live-test-key-derivation-secret"

const DEV_CERT_PATH = resolve(import.meta.dirname, "../../../../.devcerts/public.crt")

const START_COMMAND =
  "  ./scripts/dev-certs.sh\n"
  + "  docker compose -f docker-compose.object-store-test.yml -p mirabase-object-store-test up -d --wait\n"
  + "Set MIRABASE_TEST_S3_ENDPOINT for another address. There is no fallback to a simulator: a pass against one would prove nothing."

function readDevCert(): Buffer {
  try {
    return readFileSync(DEV_CERT_PATH)
  } catch (error) {
    throw new Error(
      `cannot reach the test MinIO: the self-signed certificate (${DEV_CERT_PATH}) cannot be read; start it first:\n${START_COMMAND}`,
      { cause: error },
    )
  }
}

/**
 * Transport config that trusts the self-signed certificate. `NODE_EXTRA_CA_CERTS` is not used: Node reads it only at
 * process start. `httpsAgent.ca` is an explicit per-client trust anchor passed through
 * `S3ObjectStoreOptions.requestHandler`.
 */
function testRequestHandler(): S3ClientConfig["requestHandler"] {
  return { httpsAgent: { ca: [readDevCert()] }, requestTimeout: 30_000, connectionTimeout: 5_000 }
}

export type TestFetchResponse = {
  readonly status: number
  readonly headers: { get(name: string): string | null }
  text(): Promise<string>
}

/**
 * Sends a PUT to a presigned URL as a client would. The global `fetch` is not used: it trusts only the system store and
 * has no per-request CA option, and `NODE_TLS_REJECT_UNAUTHORIZED=0` would disable verification for the whole process.
 * The `ca` option of `node:https` limits the trust to this one request.
 */
export function testFetch(
  url: string,
  init: { readonly method: string; readonly headers?: Readonly<Record<string, string>>; readonly body?: Uint8Array },
): Promise<TestFetchResponse> {
  const ca = readDevCert()
  const target = new URL(url)
  return new Promise((resolvePromise, reject) => {
    const req = httpsRequest(
      {
        hostname: target.hostname,
        port: target.port,
        path: `${target.pathname}${target.search}`,
        method: init.method,
        headers: init.headers,
        ca,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on("data", (chunk: Buffer) => chunks.push(chunk))
        res.on("end", () => {
          const bodyText = Buffer.concat(chunks).toString("utf8")
          const headers = res.headers
          resolvePromise({
            status: res.statusCode ?? 0,
            headers: {
              get: (name) => {
                const value = headers[name.toLowerCase()]
                return Array.isArray(value) ? (value[0] ?? null) : (value ?? null)
              },
            },
            text: async () => bodyText,
          })
        })
      },
    )
    req.on("error", reject)
    if (init.body === undefined) req.end()
    else req.end(init.body)
  })
}

/**
 * Creates a store that points at the test MinIO, fully configured and trusting the test certificate.
 *
 * `overrides` exists for failure probes such as a wrong region or denied credentials: a store misconfigured in one
 * place signs a URL that is then sent to the same real instance.
 */
export function createTestS3Store(overrides: Partial<S3ObjectStoreOptions> = {}): S3ObjectStore {
  return createS3ObjectStore({
    endpoint: TEST_S3_ENDPOINT,
    bucket: TEST_S3_BUCKET,
    region: TEST_S3_REGION,
    accessKeyId: TEST_S3_ACCESS_KEY_ID,
    secretAccessKey: TEST_S3_SECRET_ACCESS_KEY,
    keySecret: TEST_S3_KEY_SECRET,
    forcePathStyle: true,
    requestHandler: testRequestHandler(),
    ...overrides,
  })
}

/**
 * Fails immediately when the instance is unreachable. Skipping silently would report unverified code as passing. Polls
 * because there is a short gap between container start and HTTPS readiness.
 */
export async function requireTestS3(): Promise<S3ObjectStore> {
  const store = createTestS3Store()

  let ready = false
  let lastError: unknown
  for (let attempt = 0; attempt < 30 && !ready; attempt += 1) {
    try {
      // Probe with `putObject`: the cheapest real round trip that shows the endpoint is reachable and the bucket
      // exists.
      await store.putObject({
        tenantId: TenantIdSchema.parse("tenant-readiness-probe"),
        objectId: "readiness-probe",
        body: new Uint8Array([1]),
        mediaType: "application/octet-stream",
      })
      ready = true
    } catch (error) {
      lastError = error
    }
    if (!ready) await new Promise((resolveWait) => setTimeout(resolveWait, 300))
  }
  if (!ready) {
    throw new Error(`cannot reach the test MinIO (${TEST_S3_ENDPOINT}); start it first:\n${START_COMMAND}`, { cause: lastError })
  }
  return store
}
