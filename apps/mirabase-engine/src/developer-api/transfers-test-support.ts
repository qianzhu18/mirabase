import { createHash } from "node:crypto"

import { expect } from "vitest"

import { TenantIdSchema } from "../access/auth/index.js"
import { createMemoryObjectStore, type MemoryObjectStore } from "../object-store/index.js"
import { runTreeJobs, type TreeJobHooks } from "../cloud-api/tree-jobs/index.js"
import { readTar, type TarMember } from "../imports/tar-stream.js"
import { TAR_END, tarFileHeader, tarPadding } from "../imports/tar-writer.js"
import { keyHeaders } from "./api-key-test-support.js"
import { fileClient, type FileClient, type Json } from "./file-test-support.js"
import { openReadWorld, SPACE, type ReadWorld } from "./read-root-test-support.js"
import { TREE_TENANT } from "./tree-test-support.js"
import { ok } from "./write-root-test-support.js"

// Test fixture for export and import: the read root world (alice is the owner; carol and the Agent have read root
// `/team`) with originals in the object store. The store is an in-memory implementation owned by the test, which
// inspects artifacts and open multipart uploads. Alice also has an empty Space `B` as the round-trip import target.
// The executor does not run in the background: tests call `runTreeJobs` and hooks decide the interleaving, with no
// sleeping.

export const SPACE_B = "col-transfer-b"
export const EXPORTS = `${SPACE}/exports`
export const IMPORTS = `${SPACE}/imports`
export const B_IMPORTS = `/v2/spaces/${SPACE_B}/imports`
export const B_FILES = `/v2/spaces/${SPACE_B}/files`

export type TransferWorld = ReadWorld & {
  readonly store: MemoryObjectStore
  readonly filesB: FileClient
}

export async function openTransferWorld(): Promise<TransferWorld> {
  const store = createMemoryObjectStore()
  const world = await openReadWorld({ captureOriginStore: "object", objectStore: store })
  await world.fixture.admin.query(
    "INSERT INTO collections (id, tenant, name, owner_principal_id) VALUES ($1, $2, 'B', 'principal-alice')",
    [SPACE_B, TREE_TENANT],
  )
  return { ...world, store, filesB: fileClient(world.app, () => world.admin.token, B_FILES) }
}

export function send(world: TransferWorld, method: string, path: string, body?: unknown, token = world.admin.token, headers: Readonly<Record<string, string>> = {}): Promise<Response> {
  return Promise.resolve(world.app.request(path, {
    method, headers: keyHeaders(token, headers), ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }))
}

/** Expects 202 with `Location` pointing to the job and returns the job id. */
export async function queued(response: Response): Promise<string> {
  expect(response.status, await response.clone().text()).toBe(202)
  const body = await response.json() as { job_id: string }
  expect(body.job_id).toMatch(/^tjb_/u)
  expect(response.headers.get("location")).toBe(`/v2/jobs/${body.job_id}`)
  return body.job_id
}

export type JobBody = {
  readonly id: string
  readonly status: string
  readonly stage: string
  readonly progress: { readonly done: number; readonly total?: number }
  readonly result?: Json & {
    readonly archive?: { readonly size_bytes: number; readonly sha256: string; readonly media_type: string; readonly expires_at: string }
    readonly failures?: readonly { readonly index: number; readonly code: string }[]
  }
  readonly error?: { readonly code: string; readonly field?: string }
}

export async function job(world: TransferWorld, jobId: string, token = world.admin.token): Promise<JobBody> {
  return ok<JobBody>(await send(world, "GET", `/v2/jobs/${jobId}`, undefined, token))
}

export function run(world: TransferWorld, hooks?: TreeJobHooks): Promise<number> {
  return runTreeJobs(world.fixture.engine, hooks === undefined ? {} : { hooks })
}

/**
 * Makes the lease expired and claimable again, as after 60 seconds with a dead executor or when a backoff is due. Time
 * is changed only in the database.
 */
export async function makeClaimable(world: TransferWorld, jobId: string): Promise<void> {
  await world.fixture.admin.query(
    "UPDATE tree_jobs SET lease_expires_at = now() - interval '1 second', next_run_at = now() - interval '1 second' WHERE id = $1",
    [jobId],
  )
}

async function* chunked(bytes: Uint8Array): AsyncGenerator<Uint8Array> {
  for (let offset = 0; offset < bytes.byteLength; offset += 4096) yield bytes.subarray(offset, offset + 4096)
}

export type ArchiveMember = { readonly path: string | undefined; readonly text: string; readonly bytes: Uint8Array | undefined }

/** Reads the export artifact back from the object store and unpacks it. */
export async function archiveOf(world: TransferWorld, jobId: string): Promise<{ readonly bytes: Uint8Array; readonly members: readonly ArchiveMember[] }> {
  const row = (await world.fixture.admin.query<{ artifact_object_ref: string | null }>(
    "SELECT artifact_object_ref FROM tree_jobs WHERE id = $1", [jobId],
  )).rows[0]
  if (row?.artifact_object_ref === undefined || row.artifact_object_ref === null) throw new Error("no artifact")
  const bytes = await world.store.readObject({ tenantId: TenantIdSchema.parse(TREE_TENANT), objectRef: row.artifact_object_ref })
  const members: ArchiveMember[] = []
  for await (const member of readTar(chunked(bytes), { maxBodyBytes: 64 * 1024 * 1024, maxTotalBytes: 1024 ** 3 })) {
    members.push({ path: member.path, bytes: member.body, text: new TextDecoder().decode(member.body ?? new Uint8Array(0)) })
  }
  return { bytes, members }
}

export function memberNames(members: readonly Pick<TarMember, "path">[]): readonly (string | undefined)[] {
  return members.map((member) => member.path)
}

export type TarInput = { readonly path: string; readonly body: string | Uint8Array }

/** Builds an archive of regular files with the export writer. */
export function tarOf(files: readonly TarInput[]): Uint8Array {
  const parts: Uint8Array[] = []
  files.forEach((file, ordinal) => {
    const body = typeof file.body === "string" ? new TextEncoder().encode(file.body) : file.body
    parts.push(tarFileHeader({ path: file.path, size: body.byteLength, mtime: 1_700_000_000, ordinal }), body, tarPadding(body.byteLength))
  })
  parts.push(TAR_END)
  return Buffer.concat(parts)
}

/** Builds a ustar header by hand for types the writer does not emit, such as symlinks and directories. */
export function rawTarHeader(name: string, type: string, size: number): Uint8Array {
  const encoder = new TextEncoder()
  const header = new Uint8Array(512)
  header.set(encoder.encode(name).subarray(0, 100), 0)
  header.set(encoder.encode(size.toString(8).padStart(11, "0")), 124)
  header.fill(0x20, 148, 156)
  header.set(encoder.encode(type), 156)
  header.set(encoder.encode("ustar\u000000"), 257)
  let sum = 0
  for (const byte of header) sum += byte
  header.set(encoder.encode(`${sum.toString(8).padStart(6, "0")}\u0000 `), 148)
  return header
}

/** Stores the archive as a file in Space A and returns its Entry id, the import source. */
export async function uploadArchive(world: TransferWorld, path: string, bytes: Uint8Array, mediaType = "application/x-tar"): Promise<string> {
  const written = await world.files.write(path, bytes, { "content-type": mediaType })
  return written.entry.id
}

/**
 * Archives over 16 MiB use a multipart upload: the bytes are sent to the in-memory store as a client would, then
 * `complete` is called. Returns the Entry id.
 */
export async function uploadLargeArchive(world: TransferWorld, path: string, bytes: Uint8Array): Promise<string> {
  const created = await send(world, "POST", `${SPACE}/uploads`, {
    path, size: bytes.byteLength, media_type: "application/x-tar", checksum_sha256: createHash("sha256").update(bytes).digest("base64"),
  })
  const upload = await ok<{ id: string; part_size: number }>(created, 201)
  const ledger = (await world.fixture.admin.query<{ multipart_upload_id: string }>(
    "SELECT multipart_upload_id FROM upload_ledger WHERE id = $1", [upload.id],
  )).rows[0]
  if (ledger === undefined) throw new Error("no ledger row")
  const parts: Json[] = []
  for (let index = 0; index * upload.part_size < bytes.byteLength; index += 1) {
    const slice = bytes.subarray(index * upload.part_size, (index + 1) * upload.part_size)
    const { eTag } = await world.store.putMultipartPart({ multipartUploadId: ledger.multipart_upload_id, partNumber: index + 1, bytes: slice })
    parts.push({ part_number: index + 1, etag: eTag })
  }
  const done = await ok<{ entry: { id: string } }>(await send(world, "POST", `/v2/uploads/${upload.id}/complete`, { parts }))
  return done.entry.id
}
