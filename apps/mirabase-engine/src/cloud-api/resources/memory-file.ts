import { createHash } from "node:crypto"
import { answerMasksSecrets } from "../../memory/capability-switches.js"
import { maskedMemoryMarkdown } from "../evidence-masking.js"
import type { Context } from "hono"

import { memoryDreamingEnabled } from "../../developer-api/config.js"
import { memoryIndexEtag, recentFileEtag } from "../../dreaming/memory-index.js"
import type { Engine } from "../../engine.js"
import { EngineError } from "../../engine-error.js"
import { readMemoryContext } from "../../recall/memory-fusion-read.js"
import { recordAccessEvent } from "../../access/access-events.js"
import type { AuthContext } from "../../access/auth/index.js"
import type { CloudHonoEnv } from "../http.js"
import { renderMemoryIndexFor, renderRecentFor } from "../memory-index-read.js"
import { assertOnlyQuery, singleQuery } from "./developer-page.js"
import { requireVisibleSpace } from "./developer-space-routes.js"
import type { MemoryContextSection } from "../../contracts/memory-context-contract.js"

/**
 * `/.mirabase/memory/MEMORY.md`: the `agent_start` tier of `fuseMemoryContext` rendered as deterministic text, suitable
 * as a prompt-cache prefix. The same memories yield the same bytes, so the ETag is the content hash; only kind and text
 * are rendered, never time, id or reader. The budget is the fusion layer's maximum.
 *
 * It is not a node: `tree` does not list it, it has no versions, and only `GET` and `HEAD` are allowed (writes return
 * 405).
 */
const MEMORY_FILE_BUDGET_TOKENS = 2_000
const MEDIA_TYPE = "text/markdown; charset=utf-8"

const HEADINGS: Readonly<Record<MemoryContextSection["source"], string>> = {
  agent: "Agent",
  project: "Project",
  account: "Account",
  usage: "Recent signals",
}

/**
 * Memory text may contain line breaks. Continuation lines are indented so they stay in one list item and cannot start a
 * heading.
 */
function listItem(section: MemoryContextSection): string {
  const lines = section.text.trim().split(/\r?\n/u)
  return `- (${section.kind}) ${lines.map((line) => line.trimEnd()).join("\n  ")}`
}

/** Renders the memory file. Groups appear in fusion order, and so do the items within a group. */
export function renderMemoryFile(sections: readonly MemoryContextSection[]): string {
  const groups = new Map<MemoryContextSection["source"], string[]>()
  for (const section of sections) {
    const items = groups.get(section.source) ?? []
    items.push(listItem(section))
    groups.set(section.source, items)
  }
  const blocks = [...groups].map(([source, items]) => `## ${HEADINGS[source]}\n\n${items.join("\n")}`)
  return `${["# Memory", ...blocks].join("\n\n")}\n`
}

export function memoryFileEtag(body: string): string {
  return `"mf1.${createHash("sha256").update(body, "utf8").digest("hex")}"`
}

/** Returns whether `If-None-Match` matches the ETag, so a repeated read need not resend the body. */
export function matchesEtag(header: string | undefined, etag: string): boolean {
  if (header === undefined) return false
  return header.trim() === "*" || header.split(",").some((candidate) => candidate.trim().replace(/^W\//u, "") === etag)
}

type VirtualFile = { readonly body: string; readonly etag: string }

/**
 * With dreaming off this is `renderMemoryFile`, with unchanged bytes and ETag; with dreaming on it uses the `mf2.`
 * format. The switch is per deployment, not per Space: this is a deterministic read that changes no data.
 */
async function memoryFile(engine: Engine, auth: AuthContext, spaceId: string): Promise<VirtualFile> {
  if (memoryDreamingEnabled(engine.env)) {
    const body = await renderMemoryIndexFor(engine, auth, spaceId)
    return { body, etag: memoryIndexEtag(body) }
  }
  const { sections } = await readMemoryContext(engine, auth, { purpose: "agent_start", budget_tokens: MEMORY_FILE_BUDGET_TOKENS }, [spaceId])
  const body = renderMemoryFile(sections)
  return { body, etag: memoryFileEtag(body) }
}

/** `/.mirabase/memory/RECENT.md` exists only when dreaming is on; the route checks the switch first. */
async function recentFile(engine: Engine, auth: AuthContext, spaceId: string): Promise<VirtualFile> {
  const body = await renderRecentFor(engine, auth, spaceId)
  return { body, etag: recentFileEtag(body) }
}

export function memoryFileResponse(context: Context<CloudHonoEnv>, engine: Engine, auth: AuthContext, spaceId: string): Promise<Response> {
  return virtualFileResponse(context, engine, auth, spaceId, memoryFile)
}

export function recentFileResponse(context: Context<CloudHonoEnv>, engine: Engine, auth: AuthContext, spaceId: string): Promise<Response> {
  return virtualFileResponse(context, engine, auth, spaceId, recentFile)
}

async function virtualFileResponse(
  context: Context<CloudHonoEnv>,
  engine: Engine,
  auth: AuthContext,
  spaceId: string,
  render: (engine: Engine, auth: AuthContext, spaceId: string) => Promise<VirtualFile>,
): Promise<Response> {
  const raw = context.req.queries()
  assertOnlyQuery(raw, context.req.method === "HEAD" ? ["path"] : ["path", "view"])
  const view = singleQuery(raw, "view")
  if (view !== undefined && view !== "raw") throw new EngineError("view_not_available", 422, "this file only has view=raw", "view")
  await requireVisibleSpace(engine, auth, spaceId)
  const rendered = await render(engine, auth, spaceId)
  // Credentials in memory text are masked as in answers (`maskedMemoryMarkdown`); the ETag stays that of the stored text.
  const body = maskedMemoryMarkdown(rendered.body, answerMasksSecrets(engine.env))
  const { etag } = rendered
  await recordAccessEvent(engine.db, auth, { action: "memory.view", resourceKind: "memory", spaceId })
  const headers = { etag, "cache-control": "private, no-cache", "x-content-type-options": "nosniff" }
  if (matchesEtag(context.req.header("if-none-match"), etag)) return new Response(null, { status: 304, headers })
  const bytes = Buffer.from(body, "utf8")
  return new Response(context.req.method === "HEAD" ? null : bytes, {
    headers: { ...headers, "content-type": MEDIA_TYPE, "content-length": String(bytes.byteLength) },
  })
}
