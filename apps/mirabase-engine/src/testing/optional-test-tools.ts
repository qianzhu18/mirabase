import { spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import { connect } from "node:net"
import { resolve } from "node:path"

/**
 * Optional host tools and services for the test suite.
 *
 * Some tests need things that are not part of the default local stack
 * (`docker-compose.test.yml` only starts the main database and the vector index):
 *
 * - `ffmpeg` / `ffprobe` on PATH (media probing and native-note image validation);
 * - the object-store test container plus its self-signed certificate
 *   (`docker-compose.object-store-test.yml`, `scripts/dev-certs.sh`).
 *
 * Policy: **absent locally means skipped with a stated reason, absent in CI means red.**
 * A skip is only allowed when nothing asked for the dependency:
 *
 * - `CI` is set, or
 * - `MIRABASE_TEST_REQUIRE_MEDIA_TOOLS=1` / `MIRABASE_TEST_REQUIRE_OBJECT_STORE=1`, or
 * - (object store only) `MIRABASE_TEST_S3_ENDPOINT` is set explicitly
 *
 * turn the skip back into a hard failure, so the pipeline that ships the image can never
 * go green without having run these tests. This file is test-only (`src/testing/**` is
 * excluded from the production build).
 */

/** The part of vitest's test context this helper needs (`test("...", (ctx) => ...)`). */
export type SkippableTestContext = { skip(note?: string): never }

function flag(name: string): boolean {
  const value = process.env[name]?.trim().toLowerCase()
  return value !== undefined && value !== "" && value !== "0" && value !== "false"
}

function onPath(executable: string): boolean {
  const probe = spawnSync(executable, ["-version"], { stdio: "ignore", timeout: 15_000 })
  return probe.error === undefined && probe.status === 0
}

export const MEDIA_TOOLS_REQUIRED = flag("CI") || flag("MIRABASE_TEST_REQUIRE_MEDIA_TOOLS")

let mediaToolsMissing: readonly string[] | undefined

/** Names of the media tools that are not runnable on this host (empty when both are). */
export function missingMediaTools(): readonly string[] {
  mediaToolsMissing ??= ["ffmpeg", "ffprobe"].filter((tool) => !onPath(tool))
  return mediaToolsMissing
}

export function mediaToolsSkipReason(): string | undefined {
  const missing = missingMediaTools()
  if (missing.length === 0 || MEDIA_TOOLS_REQUIRED) return undefined
  return `${missing.join(" and ")} not on PATH; install ffmpeg to run this test `
    + "(set MIRABASE_TEST_REQUIRE_MEDIA_TOOLS=1 to fail instead of skipping)"
}

/**
 * First line of a test that shells out to the real `ffmpeg` / `ffprobe`:
 *
 *   test("...", async (ctx) => { skipWithoutMediaTools(ctx); ... })
 *
 * Skips with a reason when the tools are absent and nothing required them; otherwise
 * returns and lets the test run (and fail loudly if a required tool is missing).
 */
export function skipWithoutMediaTools(ctx: SkippableTestContext): void {
  const reason = mediaToolsSkipReason()
  if (reason !== undefined) ctx.skip(reason)
}

export const OBJECT_STORE_REQUIRED =
  flag("CI") || flag("MIRABASE_TEST_REQUIRE_OBJECT_STORE") || (process.env["MIRABASE_TEST_S3_ENDPOINT"]?.trim() ?? "") !== ""

const DEV_CERT_PATH = resolve(import.meta.dirname, "../../../../.devcerts/public.crt")

function portOpen(host: string, port: number): Promise<boolean> {
  return new Promise((done) => {
    const socket = connect({ host, port })
    const finish = (open: boolean): void => {
      socket.destroy()
      done(open)
    }
    socket.setTimeout(1_500, () => finish(false))
    socket.once("connect", () => finish(true))
    socket.once("error", () => finish(false))
  })
}

/**
 * Why the live object-store tests cannot run here, or `undefined` when they must run.
 * `endpoint` is the address the suite would use (see `s3-test-config.ts`).
 */
export async function objectStoreSkipReason(endpoint: string): Promise<string | undefined> {
  if (OBJECT_STORE_REQUIRED) return undefined
  const hint =
    "run ./scripts/dev-certs.sh and `docker compose -f docker-compose.object-store-test.yml up -d --wait` "
    + "(set MIRABASE_TEST_REQUIRE_OBJECT_STORE=1 to fail instead of skipping)"
  if (!existsSync(DEV_CERT_PATH)) return `object-store test certificate .devcerts/public.crt is missing; ${hint}`
  const url = new URL(endpoint)
  const port = url.port === "" ? 443 : Number(url.port)
  if (!(await portOpen(url.hostname, port))) return `object-store test service is not listening on ${url.host}; ${hint}`
  return undefined
}
