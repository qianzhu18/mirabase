import type { Context, Hono } from "hono"

import { answerMasksSecrets } from "../../memory/capability-switches.js"
import { maskedMemoryJson } from "../evidence-masking.js"
import { recordAccessEvent } from "../../access/access-events.js"
import { requireCapability, type AuthContext, type AuthServices } from "../../access/auth/index.js"
import { memoryEvidenceEnabled } from "../../developer-api/config.js"
import {
  PROFILE_DEFAULT_TOKENS, PROFILE_MAX_TOKENS, PROFILE_SECTIONS, type CompiledProfile, type ProfileSection,
} from "../../dreaming/profile-render.js"
import type { Engine } from "../../engine.js"
import { assertDelegatedSpaces } from "../delegation-bounds.js"
import { developerSpaceId } from "../developer-default-space.js"
import { authenticateCloudRequest, type CloudHonoEnv } from "../http.js"
import { readSpaceProfile } from "../profile-view.js"
import { assertOnlyQuery, queryError, singleQuery, type RawQuery } from "./developer-page.js"
import { requireVisibleSpace } from "./developer-space-routes.js"
import { matchesEtag } from "./memory-file.js"

/**
 * `GET /v2/spaces/{id}/profile` and the virtual file `/.mirabase/memory/PROFILE.md` (`MIRABASE_MEMORY_PROFILE`): a
 * read with no model call. Changing a line is the existing memory command on its id (`correct`, `DELETE`, `review`);
 * there is no write here. The read is in `profile-view.ts`, the rendering in `dreaming/profile-render.ts`.
 */
const SCOPES = ["project", "agent"] as const
const MARKDOWN = "text/markdown; charset=utf-8"

function sectionsOf(raw: RawQuery): readonly ProfileSection[] | undefined {
  const value = singleQuery(raw, "sections")
  if (value === undefined) return undefined
  const names = value.split(",").map((name) => name.trim()).filter((name) => name !== "")
  const message = `sections must be one or more of ${PROFILE_SECTIONS.join(", ")}`
  if (names.length === 0) throw queryError(message, "sections")
  return names.map((name) => {
    const known = PROFILE_SECTIONS.find((section) => section === name)
    if (known === undefined) throw queryError(message, "sections")
    return known
  })
}

function maxTokensOf(raw: RawQuery): number {
  const value = singleQuery(raw, "max_tokens")
  if (value === undefined) return PROFILE_DEFAULT_TOKENS
  const parsed = /^\d{1,5}$/u.test(value) ? Number(value) : Number.NaN
  if (!(parsed >= 1 && parsed <= PROFILE_MAX_TOKENS)) throw queryError(`max_tokens must be an integer from 1 to ${String(PROFILE_MAX_TOKENS)}`, "max_tokens")
  return parsed
}

function wantsMarkdown(context: Context<CloudHonoEnv>): boolean {
  const accept = context.req.header("accept") ?? ""
  return /(?:^|,)\s*text\/markdown\b/iu.test(accept) && !/(?:^|,)\s*application\/json\b/iu.test(accept)
}

function markdownResponse(context: Context<CloudHonoEnv>, profile: CompiledProfile): Response {
  const headers = { etag: profile.etag, "cache-control": "private, no-cache", vary: "accept", "x-content-type-options": "nosniff" }
  if (matchesEtag(context.req.header("if-none-match"), profile.etag)) return new Response(null, { status: 304, headers })
  const bytes = Buffer.from(profile.markdown, "utf8")
  return new Response(context.req.method === "HEAD" ? null : bytes, {
    headers: { ...headers, "content-type": MARKDOWN, "content-length": String(bytes.byteLength) },
  })
}

/**
 * `/.mirabase/memory/PROFILE.md`: the project profile of the Space at the default budget, as Markdown. The caller
 * (`developer-file-routes.ts`) has checked the switch and the capability.
 */
export async function profileFileResponse(context: Context<CloudHonoEnv>, engine: Engine, auth: AuthContext, spaceId: string): Promise<Response> {
  const raw = context.req.queries()
  assertOnlyQuery(raw, context.req.method === "HEAD" ? ["path"] : ["path", "view"])
  const view = singleQuery(raw, "view")
  // 422 `validation_error`, not `view_not_available`: the MCP file tools retry `view_not_available` with `view=raw`,
  // and the public knowledge-repository transport forwards file reads with `view=text` under a key of its own. With
  // this code those tools do not reach the profile; `memory-profile.test.ts` pins it.
  if (view !== undefined && view !== "raw") throw queryError("this file only has view=raw", "view")
  assertDelegatedSpaces(auth, [spaceId])
  await requireVisibleSpace(engine, auth, spaceId)
  const profile = maskedMemoryJson(await readSpaceProfile(engine, auth, { spaceId, scope: "project", candidates: false, revisions: memoryEvidenceEnabled(engine.env) }), answerMasksSecrets(engine.env))
  await recordAccessEvent(engine.db, auth, { action: "memory.profile.read", resourceKind: "memory", spaceId })
  return markdownResponse(context, profile)
}

export function registerDeveloperProfileRoutes(app: Hono<CloudHonoEnv>, engine: Engine, authServices: AuthServices): void {
  app.get("/v2/spaces/:space_id/profile", async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    requireCapability(auth, "knowledge:read")
    const raw = context.req.queries()
    assertOnlyQuery(raw, ["scope", "sections", "max_tokens", "include"])
    const scope = singleQuery(raw, "scope") ?? "project"
    const known = SCOPES.find((candidate) => candidate === scope)
    if (known === undefined) throw queryError(`scope must be one of ${SCOPES.join(", ")}`, "scope")
    const include = singleQuery(raw, "include")
    if (include !== undefined && include !== "candidates") throw queryError("include must be candidates", "include")
    const query = { scope: known, sections: sectionsOf(raw), maxTokens: maxTokensOf(raw), candidates: include === "candidates" }
    const spaceId = developerSpaceId(context)
    assertDelegatedSpaces(auth, [spaceId])
    await requireVisibleSpace(engine, auth, spaceId)
    const profile = maskedMemoryJson(await readSpaceProfile(engine, auth, { ...query, spaceId, revisions: memoryEvidenceEnabled(engine.env) }), answerMasksSecrets(engine.env))
    await recordAccessEvent(engine.db, auth, { action: "memory.profile.read", resourceKind: "memory", spaceId })
    if (wantsMarkdown(context)) return markdownResponse(context, profile)
    const headers = { etag: profile.etag, "cache-control": "private, no-cache", vary: "accept" }
    if (matchesEtag(context.req.header("if-none-match"), profile.etag)) return new Response(null, { status: 304, headers })
    const { markdown: _markdown, ...body } = profile
    return context.json({ space_id: spaceId, scope: known, ...body }, 200, headers)
  })
}
