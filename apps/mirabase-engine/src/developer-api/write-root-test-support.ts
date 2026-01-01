import { createHash } from "node:crypto"

import type { ExtractionResult, FactExtractor } from "../adapters/llm.js"
import { createMemoryObjectStore, type MemoryObjectStore } from "../object-store/index.js"
import { MULTIPART_THRESHOLD_BYTES } from "../object-store/validation.js"
import { processUntilIdle } from "../ingest.js"
import { distillationReply, scriptedClassifier, textParsers } from "../ingest/distill-test-support.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { branchClient, type BranchClient } from "./branch-test-support.js"
import { errorOf, FILE_ENV, fileClient, type FileClient, type FileWriteBody, type Json } from "./file-test-support.js"
import { TREE_SPACE, TREE_TENANT } from "./tree-test-support.js"

// Test fixture for the write root: alice owns the Space, carol is a human editor with a root, and the Agent
// (`principal-editor`, `direct` mode) has a root. Both roots are `/team`, set through the real member API. The model is
// scripted, so conversation ingest yields candidate facts.

export const SPACE = `/v2/spaces/${TREE_SPACE}`
export const MEMBERS = `${SPACE}/members`
export const OPERATIONS = `${SPACE}/tree/operations`
export const UPLOADS = `${SPACE}/uploads`
export const BIG = Buffer.alloc(MULTIPART_THRESHOLD_BYTES + 10, 7)

export const ENV = {
  ...FILE_ENV,
  MIRABASE_AUTO_SUMMARIZE: "off",
  MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "0",
  MIRABASE_AUTO_DISTILL_DELAY_SECONDS: "0",
}

export type World = {
  readonly fixture: ApiKeyFixture
  readonly app: ApiKeyFixture["app"]
  readonly objectStore: MemoryObjectStore
  readonly admin: SeededApiKey
  readonly carol: SeededApiKey
  readonly agent: SeededApiKey
  /** File client of the owner. */
  readonly files: FileClient
  /** File client of carol. */
  readonly scoped: FileClient
  readonly branches: BranchClient
}

const distiller: FactExtractor = {
  configured: true,
  extractFacts: (prompt: string): Promise<ExtractionResult> => Promise.resolve({
    kind: "generated",
    json: distillationReply(prompt.replace(/"text":"[^"\\]*\\n/u, "\"text\":\"").replace(/\[message time unknown\] [a-z]+: /gu, "")),
  }),
}

export async function openWorld(): Promise<World> {
  const objectStore = createMemoryObjectStore()
  const fixture = await createApiKeyFixture({
    objectStore, engineEnv: ENV, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
    parsers: textParsers(), classifier: scriptedClassifier("personal"), engineOverrides: { distiller },
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['agent'] WHERE id = 'principal-editor'")
  const admin = await fixture.seedKey({ principalId: "principal-alice" })
  const carol = await fixture.seedKey({ principalId: "principal-carol" })
  const agent = await fixture.seedKey({ principalId: "principal-editor" })
  const app = fixture.appWithEnv(ENV)
  const world: World = {
    fixture, app, objectStore, admin, carol, agent,
    files: fileClient(app, () => admin.token),
    scoped: fileClient(app, () => carol.token),
    branches: branchClient(() => app, () => admin.token),
  }
  await world.files.write("/team/in.md", "inside")
  await world.files.write("/team/sub/deep.md", "deep")
  await world.files.write("/outside.md", "outside")
  await setMember(world, "principal-carol", { role: "editor", write_root: "/team" })
  await setMember(world, "principal-editor", { role: "editor", write_mode: "direct", write_root: "/team" })
  return world
}

export function send(
  world: World,
  method: string,
  path: string,
  body?: unknown,
  token: string = world.admin.token,
  headers: Readonly<Record<string, string>> = {},
): Promise<Response> {
  return Promise.resolve(world.app.request(path, {
    method, headers: keyHeaders(token, headers), ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }))
}

export async function ok<T = Json>(response: Response, status?: number): Promise<T> {
  const text = await response.clone().text()
  if (status === undefined ? response.status >= 300 : response.status !== status) {
    throw new Error(`expected ${String(status ?? "2xx")}, got ${String(response.status)}: ${text}`)
  }
  return await response.json() as T
}

export type Failure = { readonly status: number; readonly code: unknown; readonly field?: unknown; readonly action?: unknown }

/**
 * Returns the main fields of the error envelope. `files/batch` errors are inside a 200 response; the first one is read.
 */
export async function failureOf(response: Response): Promise<Failure> {
  if (response.status === 200) {
    const body = await response.json() as { data?: readonly (Json & { error?: Json })[] }
    const item = body.data?.[0]
    if (item?.error === undefined) return { status: 200, code: undefined }
    const remediation = item.error["remediation"] as Json | undefined
    return { status: Number(item["status"]), code: item.error["code"], field: item.error["field"], action: remediation?.["action"] }
  }
  if (response.headers.get("content-type")?.startsWith("application/json") !== true) return { status: response.status, code: undefined }
  const error = await errorOf(response)
  const remediation = error["remediation"] as Json | undefined
  return { status: response.status, code: error["code"], field: error["field"], action: remediation?.["action"] }
}

export async function setMember(world: World, principalId: string, body: Json, token = world.admin.token): Promise<Json> {
  return ok(await send(world, "PUT", `${MEMBERS}/${principalId}`, body, token))
}

export async function entryIdOf(world: World, path: string): Promise<string> {
  const body = await ok<{ id: string }>(await world.files.get(path, "&view=meta"))
  return body.id
}

export async function writeFile(world: World, path: string, text: string): Promise<FileWriteBody> {
  return world.files.write(path, text)
}

export function checksum(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("base64")
}

export type Upload = { readonly id: string; readonly part_size: number }

export function createUpload(world: World, path: string, token: string): Promise<Response> {
  return send(world, "POST", UPLOADS, { path, size: BIG.byteLength, media_type: "application/pdf", checksum_sha256: checksum(BIG) }, token)
}

/** Uploads the bytes as a client would and returns the part list that `complete` expects. */
export async function uploadParts(world: World, upload: Upload): Promise<readonly Json[]> {
  const row = (await world.fixture.admin.query<{ multipart_upload_id: string }>(
    "SELECT multipart_upload_id FROM upload_ledger WHERE id = $1", [upload.id],
  )).rows[0]
  if (row === undefined) throw new Error("no ledger row")
  const parts: Json[] = []
  for (let index = 0; index * upload.part_size < BIG.byteLength; index += 1) {
    const slice = BIG.subarray(index * upload.part_size, (index + 1) * upload.part_size)
    const { eTag } = await world.objectStore.putMultipartPart({ multipartUploadId: row.multipart_upload_id, partNumber: index + 1, bytes: slice })
    parts.push({ part_number: index + 1, etag: eTag })
  }
  return parts
}

export async function projectMemory(world: World, text: string): Promise<string> {
  const body = await ok<{ id: string }>(await send(world, "POST", "/v2/memories", { scope: "project", space_id: TREE_SPACE, kind: "decision", text }), 201)
  await processUntilIdle(world.fixture.engine)
  return body.id
}

/** Ingests a conversation with a key that lacks `memory:confirm`, so distillation yields a candidate fact. */
export async function candidateFact(world: World): Promise<string> {
  const writer = await world.fixture.seedKey({ principalId: "principal-alice", capabilities: ["knowledge:read", "knowledge:write"] })
  const body = { kind: "conversation", session_id: "wr-session", messages: [{ role: "user", content: "周六上午我把旧机房的备份磁带搬去了北郊仓库。" }] }
  await ok(await send(world, "POST", `${SPACE}/ingest`, body, writer.token), 202)
  // Distillation is paced per tenant (`jobs_distill_pacing_ix`) and the files written by the fixture push this job
  // back, so it is released directly.
  for (let round = 0; round < 5; round += 1) {
    await processUntilIdle(world.fixture.engine)
    const waiting = await world.fixture.admin.query(
      "UPDATE jobs SET run_after = now() WHERE stage = 'distill' AND status = 'queued' AND run_after > now() RETURNING id",
    )
    if (waiting.rows.length === 0) break
  }
  const row = (await world.fixture.admin.query<{ id: string }>(
    "SELECT id FROM facts WHERE tenant = $1 AND strpos(id, 'distill:') = 1 AND review_state = 'pending' ORDER BY id LIMIT 1", [TREE_TENANT],
  )).rows[0]
  if (row === undefined) throw new Error("no candidate fact")
  return row.id
}

export const memoryPath = (id: string): string => `/v2/memories/${encodeURIComponent(id)}`
