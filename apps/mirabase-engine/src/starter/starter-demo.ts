import type { StarterCredentials } from "./starter-state.js"
import { withoutTrailingSlashes } from "../requests/developer-public-url.js"

/**
 * The starter's demo: the core loop over the public REST API, against the engine in the same container.
 *
 *   write a file → edit it → list versions and diff → memories extracted from it, each pointing at a version →
 *   a cited answer
 *
 * It uses only `/v2` routes a client would use, with the starter's root key, in a Space of its own (`demo`), so the
 * default Space is left alone. Without a model the last two steps say what to configure instead of failing.
 */

export type DemoOptions = {
  readonly credentials: StarterCredentials
  /** Where the engine listens from inside its container; the public URL may be a host port mapping. */
  readonly localUrl: string
  readonly write: (line: string) => void
  /** Whether this engine has a chat model (`LLM_BASE_URL`): without one nothing extracts memories or answers. */
  readonly modelConfigured: boolean
  readonly memoryTimeoutMs?: number
  readonly fetch?: typeof fetch
}

type Json = Record<string, unknown>

const DEMO_SPACE_EXTERNAL_ID = "starter-demo"
const PATH = "/demo/launch.md"
const FIRST = "# Launch plan\n\nWe ship the Quokka release on Friday.\nTina owns the launch checklist.\n"
const OLD_TEXT = "on Friday"
const NEW_TEXT = "on Monday"
const QUESTION = "When do we ship the Quokka release?"

class DemoHttpError extends Error {
  constructor(readonly status: number, readonly code: string | undefined, message: string) {
    super(message)
  }
}

export async function runStarterDemo(options: DemoOptions): Promise<void> {
  const http = options.fetch ?? fetch
  const base = withoutTrailingSlashes(options.localUrl)
  const auth = { authorization: `Bearer ${options.credentials.api_key}` }
  const out = options.write

  const call = async (method: string, path: string, init: { body?: string; headers?: Record<string, string> } = {}): Promise<{ status: number; body: Json; headers: Headers }> => {
    const response = await http(`${base}${path}`, { method, headers: { ...auth, ...init.headers }, ...(init.body === undefined ? {} : { body: init.body }) })
    const text = await response.text()
    const body = text === "" ? {} : (JSON.parse(text) as Json)
    if (response.status >= 400) {
      const error = body["error"] as Json | undefined
      throw new DemoHttpError(response.status, error?.["code"] as string | undefined, `${method} ${path} answered ${response.status} ${String(error?.["code"] ?? "")}: ${String(error?.["message"] ?? text)}`)
    }
    return { status: response.status, body, headers: response.headers }
  }
  const json = (value: unknown) => ({ body: JSON.stringify(value), headers: { "content-type": "application/json" } })

  out("Mirabase demo: the core loop over the REST API, in a Space named \"Starter demo\".")
  out("")

  // A Space of its own, found again on a rerun by its external id.
  const found = await call("GET", `/v2/spaces?external_id=${DEMO_SPACE_EXTERNAL_ID}`)
  const existing = (found.body["data"] as Json[] | undefined)?.[0]
  const spaceId = existing !== undefined
    ? String(existing["id"])
    : String((await call("POST", "/v2/spaces", json({ name: "Starter demo", external_id: DEMO_SPACE_EXTERNAL_ID }))).body["id"])
  const files = `/v2/spaces/${spaceId}/files`
  const q = `?path=${encodeURIComponent(PATH)}`

  // 1. Write. A rerun writes the same bytes again, which makes no new version; start from the first text each time.
  const written = await call("PUT", `${files}${q}`, { body: FIRST, headers: { "content-type": "text/markdown" } })
  const v1 = String(written.body["version_id"])
  const entryId = String(written.body["entry_id"] ?? (written.body["entry"] as Json | undefined)?.["id"] ?? "")
  out(`1. Write ${PATH}`)
  out(`   version ${v1}`)

  // 2. Edit with a precondition: the edit applies only to the version we read.
  const edited = await call("PATCH", `${files}${q}`, {
    ...json({ edits: [{ old_text: OLD_TEXT, new_text: NEW_TEXT }] }),
    headers: { "content-type": "application/json", "if-match": `"${v1}"` },
  })
  const v2 = String(edited.body["version_id"])
  out(`2. Edit "${OLD_TEXT}" to "${NEW_TEXT}" with If-Match: "${v1}"`)
  out(`   version ${v2}`)

  // 3. History and diff.
  const versions = (await call("GET", `${files}/versions${q}`)).body["data"] as Json[]
  out(`3. History of ${PATH}: ${versions.length} versions in total, newest first: ${versions.slice(0, 2).map((version) => String(version["id"])).join(", ")}`)
  const diff = await call("GET", `${files}/diff${q}&from=${encodeURIComponent(v1)}`)
  const changed = String(diff.body["unified_diff"] ?? "").split("\n").filter((line) => /^[+-][^+-]/u.test(line))
  for (const line of changed) out(`   ${line}`)

  // 4. Memories extracted from the file, each pointing at the version it came from.
  out("4. Memories extracted from the file (processing runs in the background)")
  const memories = options.modelConfigured ? await waitForMemories(call, spaceId, v2, options.memoryTimeoutMs ?? 60_000) : "no_model"
  if (memories === "no_model") {
    out("   skipped: no model is configured. Set LLM_BASE_URL, LLM_MODEL and LLM_API_KEY, or use the stand-in model")
    out("   (compose.quickstart.yml starts it by default).")
  } else if (memories.length === 0) {
    out("   none yet; the worker may still be busy. Run the demo again in a few seconds.")
  } else {
    for (const memory of memories) {
      out(`   "${memory.text}"`)
      const where = memory.path ?? (memory.entryId === entryId ? PATH : memory.entryId)
      out(`     from ${where} @ ${memory.versionId}${memory.versionId === v2 ? " (the edited version)" : ""}`)
    }
  }

  // 5. A cited answer.
  out(`5. Answer: ${QUESTION}`)
  try {
    const answer = await call("POST", "/v2/retrieval/answer", json({ question: QUESTION, space_ids: [spaceId] }))
    out(`   ${String(answer.body["answer"] ?? "").trim()}`)
    for (const citation of (answer.body["citations"] as Json[] | undefined) ?? []) {
      out(`   [${String(citation["citation_id"])}] ${String(citation["path"] ?? citation["entry_id"])} @ ${String(citation["version_id"])}`)
    }
  } catch (error) {
    if (error instanceof DemoHttpError && error.code === "answer_not_configured") {
      out("   skipped: no answer model is configured (503 answer_not_configured).")
    } else {
      throw error
    }
  }
  out("")
  out(`Done. The file, its versions and its memories stay in the Space "Starter demo" (${spaceId}).`)
}

type DemoMemory = { readonly text: string; readonly entryId: string; readonly versionId: string; readonly path: string | undefined }

async function waitForMemories(
  call: (method: string, path: string) => Promise<{ body: Json }>,
  spaceId: string,
  versionId: string,
  timeoutMs: number,
): Promise<readonly DemoMemory[]> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const listed = (await call("GET", `/v2/memories?space_id=${encodeURIComponent(spaceId)}&limit=20`)).body["data"] as Json[] | undefined
    const found: DemoMemory[] = []
    for (const memory of listed ?? []) {
      const provenance = (await call("GET", `/v2/memories/${encodeURIComponent(String(memory["id"]))}/provenance`)).body
      for (const source of (provenance["sources"] as Json[] | undefined) ?? []) {
        if (source["version_id"] !== versionId) continue
        found.push({
          text: String(memory["text"] ?? memory["statement"] ?? ""),
          entryId: String(source["entry_id"]),
          versionId: String(source["version_id"]),
          path: typeof source["path"] === "string" ? source["path"] : undefined,
        })
      }
    }
    if (found.length > 0) return found
    if (Date.now() >= deadline) return []
    await new Promise((resolve) => setTimeout(resolve, 1000))
  }
}
