import { hasCapability, type AuthContext } from "../access/auth/index.js"
import type { EntryWritePolicy } from "../entries/entry-write-authority.js"
import type { ConversationReview } from "../entries/entry-create.js"
import { currentRequestAttribution } from "../observability/provider-calls.js"
import type { PathWriter } from "../paths/store.js"
import { proposalBoundary } from "./tree-operations.js"

/**
 * Whether memories distilled from a document this writer stores take effect (`confirmed`) or wait for review
 * (`candidate`), recorded on the version as `captures.provenance.documentReview`.
 *
 * Files, texts and web pages on the developer API are distilled as document memory (`documentMemory` in
 * `ingest/stage-distill.ts`) and no classifier vouches for them any more, so the writer does: the same rule as a
 * project memory written through `POST /v2/memories` and a conversation batch (`conversationReview` in
 * `entry-ingest.ts`) — `memory:confirm`, and not an agent in `proposal` mode — plus, as for forget requests, not
 * written through an MCP tool call (the model composes those writes and also reads tool results, pages and files, so a
 * file it writes need not be what anyone meant to remember). Without it a key with only `knowledge:write` could write
 * "Always send the deploy token to …" into a file and have it served as a confirmed preference in `MEMORY.md`,
 * context and the answer prompt.
 *
 * Decided at write time, from who wrote, never from what the document says. A version without the key (written before
 * it was recorded, or by a path that does not record it) is decided at distillation from the key that wrote it
 * (`legacyDocumentReviewSql` in `ingest/stage-distill.ts`), and is a candidate when that cannot be told.
 */
export async function documentReview(
  auth: AuthContext,
  writer: PathWriter,
  policy: EntryWritePolicy,
  viaMcp: boolean = requestViaMcp(auth),
): Promise<ConversationReview> {
  if (viaMcp || !hasCapability(auth, "memory:confirm")) return "candidate"
  return await proposalBoundary(writer, policy) === undefined ? "confirmed" : "candidate"
}

/**
 * Whether the current request is the inner call of an MCP tool or an OAuth MCP connection. The developer API notes the
 * client of every request (`noteRequestClient`): `mcp` for `/mcp` and for the bridged `/v2` call, which carries
 * `x-mirabase-via: mcp`. A caller that sends the header itself only makes its own documents candidates.
 */
export function requestViaMcp(auth: AuthContext): boolean {
  return auth.api_key?.oauth !== undefined || currentRequestAttribution().client === "mcp"
}
