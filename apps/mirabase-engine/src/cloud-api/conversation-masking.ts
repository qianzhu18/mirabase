import type { AuthContext } from "../access/auth/index.js"
import { scopeEngine } from "../access/tenant-scope.js"
import type { Engine } from "../engine.js"
import { AGENT_CONVERSATION_SOURCE_TYPE } from "../entries/source-types.js"
import { directiveMode } from "../memory/capability-switches.js"
import { maskByDirectives, readDirectivesInSpaces, type Directive } from "../recall/directive-masking.js"

/**
 * Forget requests on the reads of a conversation's own text (`GET /v2/entries/{id}/content`, which the MCP tools read
 * through): with `MIRABASE_MEMORY_DIRECTIVES=apply` the sentences a request of the same Space covers are masked, by the
 * rule retrieval uses (`recall/directive-masking.ts`: same Space, said before the request, contains its first keyword).
 *
 * Only conversation batches. A conversation is a record the service wrote and nobody edits, so masking its text loses
 * nothing. A file is the user's own document: its bytes and text are returned as stored, because a read-modify-write
 * would save the mask into the file and lose the sentence for good (an undo could not bring it back). Its passages are
 * still masked in retrieval, and the memories distilled from it are retired.
 */
export async function conversationDirectives(
  engine: Engine,
  entry: { readonly id: string; readonly source_type?: string | undefined; readonly space_id: string },
): Promise<readonly Directive[]> {
  if (entry.source_type !== AGENT_CONVERSATION_SOURCE_TYPE || directiveMode(engine.env) !== "apply") return []
  // Only the requests that reach this conversation (`memory/directive-reach.ts`) mask its text.
  return (await readDirectivesInSpaces(engine, [entry.space_id], [entry.id])).filter((directive) => directive.outside?.has(entry.id) !== true)
}

type ConversationRef = { readonly id: string; readonly source_type?: string | undefined; readonly space_id: string }

/**
 * The conversations among `entries` with forget requests in effect: what the File Card withholds its summary and outline
 * for, and the Entry reads their `summary` for (`withholdConversationSummaries`). Same predicate as
 * `conversationDirectives`, batched: one read per Space naming that Space's conversations, so a request that does not
 * reach one of them (`outside`) does not count for it. Files are never read for this.
 */
export async function conversationsWithForgetRequests(
  engine: Engine,
  auth: AuthContext,
  entries: readonly ConversationRef[],
): Promise<ReadonlySet<string>> {
  const conversations = entries.filter((entry) => entry.source_type === AGENT_CONVERSATION_SOURCE_TYPE)
  if (conversations.length === 0 || directiveMode(engine.env) !== "apply") return new Set()
  const scoped = scopeEngine(engine, auth)
  const bySpace = new Map<string, string[]>()
  for (const entry of conversations) bySpace.set(entry.space_id, [...new Set([...(bySpace.get(entry.space_id) ?? []), entry.id])])
  const covered = new Set<string>()
  for (const [spaceId, ids] of bySpace) {
    const directives = await readDirectivesInSpaces(scoped, [spaceId], ids)
    for (const id of ids) if (directives.some((directive) => directive.outside?.has(id) !== true)) covered.add(id)
  }
  return covered
}

/**
 * The Entry reads (`GET /v2/entries`, `GET /v2/entries/{id}`, `view=meta` by id or path, and the MCP tools that read
 * through them) without the `summary` of a conversation with forget requests in effect: it was written from the unmasked
 * text, so it is withheld, as the File Card withholds it. Only entries that carry a summary are checked.
 */
export async function withholdConversationSummaries<T extends ConversationRef & { readonly summary?: string | undefined }>(
  engine: Engine,
  auth: AuthContext,
  entries: readonly T[],
): Promise<readonly T[]> {
  const covered = await conversationsWithForgetRequests(engine, auth, entries.filter((entry) => entry.summary !== undefined))
  if (covered.size === 0) return entries
  return entries.map((entry) => {
    if (!covered.has(entry.id)) return entry
    const { summary: _summary, ...rest } = entry
    return rest as T
  })
}

/** The conversation text with the covered sentences masked. Lines carry their message stamp; the entry time dates the rest. */
export function maskConversationText(
  text: string,
  directives: readonly Directive[],
  entry: { readonly occurred_at?: string | undefined; readonly created_at?: string | undefined },
): string {
  const at = Date.parse(entry.occurred_at ?? entry.created_at ?? "")
  return maskByDirectives(text, directives, Number.isNaN(at) ? undefined : at)
}
