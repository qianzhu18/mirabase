import { createHash } from "node:crypto"

import { createMemoryObjectStore, type MemoryObjectStore } from "../object-store/index.js"
import { MULTIPART_THRESHOLD_BYTES } from "../object-store/validation.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { branchClient, type BranchClient } from "./branch-test-support.js"
import { errorOf, FILE_ENV, fileClient, type FileClient, type Json } from "./file-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"

// Test fixture for proposals. Alice owns the Space; carol is a `proposal`-mode Agent (the author); editor is a human
// editor (the reviewer); agent is another `proposal`-mode Agent that cannot see carol's proposals; reader is a viewer.
// Members are set through the real member API.

export const SPACE = `/v2/spaces/${TREE_SPACE}`
export const PREFER = { prefer: "handling=proposal" } as const
export const BIG = Buffer.alloc(MULTIPART_THRESHOLD_BYTES + 10, 7)

export type ProposalWorld = {
  readonly fixture: ApiKeyFixture
  readonly app: ApiKeyFixture["app"]
  readonly objectStore: MemoryObjectStore
  readonly owner: SeededApiKey
  readonly author: SeededApiKey
  readonly reviewer: SeededApiKey
  readonly stranger: SeededApiKey
  readonly viewer: SeededApiKey
  /** File client of the owner. */
  readonly files: FileClient
  readonly branches: BranchClient
}

export type Receipt = {
  readonly applied: false
  readonly proposal_id: string
  readonly entry_id: string
  readonly base_version_id: string
  readonly proposed_version_id: string
}

export async function openProposalWorld(dataDir?: string): Promise<ProposalWorld> {
  const objectStore = createMemoryObjectStore()
  const fixture = await createApiKeyFixture({
    objectStore, engineEnv: FILE_ENV, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
    ...(dataDir === undefined ? {} : { dataDir }),
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['agent'] WHERE id = 'principal-carol'")
  await fixture.admin.query(
    "UPDATE principals SET roles = ARRAY['agent'], capabilities = ARRAY['knowledge:read', 'knowledge:write'] WHERE id = 'principal-agent'",
  )
  const owner = await fixture.seedKey({ principalId: "principal-alice" })
  const author = await fixture.seedKey({ principalId: "principal-carol" })
  const reviewer = await fixture.seedKey({ principalId: "principal-editor" })
  const stranger = await fixture.seedKey({ principalId: "principal-agent", capabilities: ["knowledge:read", "knowledge:write"] })
  const viewer = await fixture.seedKey({ principalId: "principal-reader", capabilities: ["knowledge:read"] })
  const app = fixture.appWithEnv(FILE_ENV)
  const world: ProposalWorld = {
    fixture, app, objectStore, owner, author, reviewer, stranger, viewer,
    files: fileClient(app, () => owner.token),
    branches: branchClient(() => app, () => owner.token),
  }
  for (const [principal, role] of [
    ["principal-carol", "editor"], ["principal-editor", "editor"], ["principal-agent", "editor"], ["principal-reader", "viewer"],
  ] as const) {
    await ok(await send(world, "PUT", `${SPACE}/members/${principal}`, { role }))
  }
  return world
}

export function send(
  world: ProposalWorld,
  method: string,
  path: string,
  body?: unknown,
  token: string = world.owner.token,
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

export async function failure(response: Response): Promise<{ readonly status: number; readonly code: unknown; readonly action: unknown } & Json> {
  const error = await errorOf(response)
  const remediation = error["remediation"] as Json | undefined
  return { ...error, status: response.status, code: error["code"], action: remediation?.["action"] }
}

/** Creates a proposal by carol against the owner's file. */
export async function propose(world: ProposalWorld, path: string, text: string, token = world.author.token): Promise<Receipt> {
  const response = await world.files.put(path, text, PREFER, token)
  return ok<Receipt>(response, 202)
}

export function proposalUrl(id: string, action?: string): string {
  return `/v2/proposals/${id}${action === undefined ? "" : `/${action}`}`
}

export function decide(world: ProposalWorld, id: string, action: "approve" | "reject" | "withdraw", token: string, body: Json = {}, headers: Readonly<Record<string, string>> = {}): Promise<Response> {
  return send(world, "POST", proposalUrl(id, action), body, token, headers)
}

export async function scalar(world: ProposalWorld, sql: string, params: readonly unknown[] = []): Promise<number> {
  return (await world.fixture.admin.query(sql, params)).rows.length
}

export function checksum(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("base64")
}

/** Uploads the bytes as a client would and returns the part list that `complete` expects. */
export async function uploadBig(world: ProposalWorld, path: string, token: string): Promise<{ readonly id: string; readonly parts: readonly Json[] }> {
  const upload = await ok<{ id: string; part_size: number }>(await send(world, "POST", `${SPACE}/uploads`, {
    path, size: BIG.byteLength, media_type: "application/pdf", checksum_sha256: checksum(BIG),
  }, token), 201)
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
  return { id: upload.id, parts }
}
