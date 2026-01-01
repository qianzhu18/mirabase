import { keyHeaders, type ApiKeyFixture } from "./api-key-test-support.js"
import { fileUrl, type FileClient, type Json } from "./file-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"

export const SPACE_ROOT = `/v2/spaces/${TREE_SPACE}`
export const BRANCHES = `${SPACE_ROOT}/branches`

export type BranchBody = {
  readonly id: string
  readonly name: string
  readonly state: string
  readonly main_changed_paths: number
  readonly base_change_seq: number
  readonly expires_at: string
  readonly parent_branch_id?: string
} & Json

export type BranchClient = {
  readonly post: (url: string, body?: unknown, headers?: Readonly<Record<string, string>>, token?: string) => Promise<Response>
  readonly get: (url: string, token?: string) => Promise<Response>
  readonly create: (name: string, extra?: Json, token?: string) => Promise<BranchBody>
  readonly put: (branchId: string, path: string, body: string | Uint8Array, headers?: Readonly<Record<string, string>>, query?: string, token?: string) => Promise<Response>
  readonly write: (branchId: string, path: string, body: string | Uint8Array, headers?: Readonly<Record<string, string>>) => Promise<Json>
  readonly read: (branchId: string, path: string, query?: string, headers?: Readonly<Record<string, string>>) => Promise<Response>
  readonly remove: (branchId: string, path: string) => Promise<Response>
  readonly ops: (branchId: string, operations: readonly Json[], headers?: Readonly<Record<string, string>>, token?: string) => Promise<Response>
  readonly checkpoint: (branchId: string, name: string, extra?: Json) => Promise<{ readonly id: string } & Json>
  readonly rollback: (branchId: string, checkpointId: string) => Promise<Response>
  readonly merge: (branchId: string, body: Json, headers?: Readonly<Record<string, string>>, token?: string) => Promise<Response>
  readonly tree: (branchId: string, query?: string) => Promise<Json & { readonly data: readonly Json[]; readonly next_cursor?: string; readonly changes_cursor: string }>
  readonly treeNames: (branchId: string, query?: string) => Promise<readonly string[]>
}

let mergeSerial = 0

export function branchClient(app: () => ApiKeyFixture["app"], defaultToken: () => string): BranchClient {
  const post: BranchClient["post"] = (url, body, headers = {}, token = defaultToken()) => Promise.resolve(app().request(url, {
    method: "POST", headers: keyHeaders(token, headers), ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }))
  const get: BranchClient["get"] = (url, token = defaultToken()) => Promise.resolve(app().request(url, { headers: keyHeaders(token) }))
  const put: BranchClient["put"] = (branchId, path, body, headers = {}, query = "", token = defaultToken()) => Promise.resolve(app().request(fileUrl(path, `&branch=${branchId}${query}`), {
    method: "PUT", headers: keyHeaders(token, { "content-type": "text/markdown", ...headers }),
    body: typeof body === "string" ? body : Uint8Array.from(body),
  }))
  const ok = async <T>(response: Response): Promise<T> => {
    if (response.status >= 300) throw new Error(await response.text())
    return await response.json() as T
  }
  const tree: BranchClient["tree"] = async (branchId, query = "") => ok(await get(`${SPACE_ROOT}/tree?branch=${branchId}${query}`))
  return {
    post, get, put, tree,
    create: async (name, extra = {}, token) => ok(await post(BRANCHES, { name, ...extra }, {}, token)),
    write: async (branchId, path, body, headers) => ok(await put(branchId, path, body, headers)),
    read: (branchId, path, query = "", headers = {}) => Promise.resolve(app().request(fileUrl(path, `&branch=${branchId}${query}`), { headers: keyHeaders(defaultToken(), headers) })),
    remove: (branchId, path) => Promise.resolve(app().request(fileUrl(path, `&branch=${branchId}`), { method: "DELETE", headers: keyHeaders(defaultToken()) })),
    ops: (branchId, operations, headers = {}, token) => post(`${SPACE_ROOT}/tree/operations?branch=${branchId}`, { operations }, headers, token),
    checkpoint: async (branchId, name, extra = {}) => ok(await post(`${BRANCHES}/${branchId}/checkpoints`, { name, ...extra })),
    rollback: (branchId, checkpointId) => post(`${BRANCHES}/${branchId}/rollback`, { checkpoint_id: checkpointId }),
    merge: (branchId, body, headers = {}, token) => {
      mergeSerial += 1
      return post(`${BRANCHES}/${branchId}/merge`, body, { "idempotency-key": `merge-${String(mergeSerial)}`, ...headers }, token)
    },
    treeNames: async (branchId, query = "") => (await tree(branchId, query)).data.map((row) => row["path"] as string),
  }
}

export async function bytesOf(response: Response): Promise<Buffer> {
  if (response.status !== 200 && response.status !== 206) throw new Error(`${String(response.status)} ${await response.text()}`)
  return Buffer.from(await response.arrayBuffer())
}

export async function mainBytes(files: FileClient, path: string): Promise<Buffer> {
  return bytesOf(await files.get(path))
}
