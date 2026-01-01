import { keyHeaders, type ApiKeyFixture } from "./api-key-test-support.js"
import { TREE_ENV, TREE_SPACE } from "./tree-test-support.js"

export const FILES = `/v2/spaces/${TREE_SPACE}/files`

export type Json = Record<string, unknown>

export type FileWriteBody = {
  readonly entry: {
    readonly id: string
    readonly latest_version_id: string
    readonly file: { readonly path: string; readonly size: number; readonly media_type: string; readonly etag: string } | null
  } & Json
  readonly version_id: string
  readonly previous_version_id?: string
  readonly version_created: boolean
}

export function fileUrl(path: string, query = "", base = FILES): string {
  return `${base}?path=${encodeURIComponent(path)}${query}`
}

export type FileClient = {
  readonly put: (path: string, body: string | Uint8Array, headers?: Readonly<Record<string, string>>, token?: string) => Promise<Response>
  /** Must succeed; returns the receipt. */
  readonly write: (path: string, body: string | Uint8Array, headers?: Readonly<Record<string, string>>, token?: string) => Promise<FileWriteBody>
  readonly patch: (path: string, edits: readonly Json[], headers?: Readonly<Record<string, string>>, token?: string) => Promise<Response>
  readonly get: (path: string, query?: string, token?: string) => Promise<Response>
  readonly head: (path: string, token?: string) => Promise<Response>
  readonly remove: (path: string, headers?: Readonly<Record<string, string>>, token?: string) => Promise<Response>
  readonly batch: (items: readonly Json[], headers?: Readonly<Record<string, string>>, token?: string) => Promise<Response>
}

/** `content-type` defaults to `text/markdown`; override it in `headers`. */
export function fileClient(app: ApiKeyFixture["app"], defaultToken: () => string, base = FILES): FileClient {
  const put: FileClient["put"] = (path, body, headers = {}, token = defaultToken()) => Promise.resolve(app.request(fileUrl(path, "", base), {
    method: "PUT", headers: keyHeaders(token, { "content-type": "text/markdown", ...headers }),
    body: typeof body === "string" ? body : Uint8Array.from(body),
  }))
  return {
    put,
    write: async (path, body, headers, token) => {
      const response = await put(path, body, headers, token)
      if (response.status !== 201 && response.status !== 200) throw new Error(await response.text())
      return await response.json() as FileWriteBody
    },
    patch: (path, edits, headers = {}, token = defaultToken()) => Promise.resolve(app.request(fileUrl(path, "", base), {
      method: "PATCH", headers: keyHeaders(token, headers), body: JSON.stringify({ edits }),
    })),
    get: (path, query = "", token = defaultToken()) => Promise.resolve(app.request(fileUrl(path, query, base), { headers: keyHeaders(token) })),
    head: (path, token = defaultToken()) => Promise.resolve(app.request(fileUrl(path, "", base), { method: "HEAD", headers: keyHeaders(token) })),
    remove: (path, headers = {}, token = defaultToken()) => Promise.resolve(app.request(fileUrl(path, "", base), {
      method: "DELETE", headers: keyHeaders(token, headers),
    })),
    batch: (items, headers = {}, token = defaultToken()) => Promise.resolve(app.request(`${base}/batch`, {
      method: "POST", headers: keyHeaders(token, headers), body: JSON.stringify({ items }),
    })),
  }
}

export const FILE_ENV = TREE_ENV

export async function errorOf(response: Response): Promise<Json> {
  return (await response.json() as { error: Json }).error
}
