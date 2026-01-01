import { z } from "zod"

import type { Queryable } from "@mirabase/database"
import { lexicalQuery } from "@mirabase/lexical"

import type { Engine } from "../../engine.js"
import { DIRECTIVE_KIND } from "../../memory/directive-guard.js"
import { currentValuesFirst, factsCarriedByChunks } from "../../recall/carried-facts.js"
import type { RoutedMemory } from "../memory-view.js"

/**
 * `output: "memories"` on `POST /v2/retrieval/search`: the same retrieval, answered with memory statements instead
 * of passages, for callers that put results straight into a prompt and pay for every token.
 *
 * Nothing is ranked here. The passages are found, authorised and ordered as for any search; this module only turns
 * them into the statements they stand for: a hit that is itself a written memory (the search finds those with
 * `include: ["memory"]`) gives that memory, and a passage
 * gives the confirmed memories distilled from it (`factsCarriedByChunks`). A passage nothing was distilled from
 * contributes nothing, so this output can be empty where the default one is not.
 */
export const SearchMemorySchema = z.object({
  id: z.string(),
  kind: z.string(),
  text: z.string(),
  entry_id: z.string(),
  path: z.string().optional(),
  url: z.string().optional(),
  occurred_at: z.string().optional(),
  modified_at: z.string().optional(),
  valid_from: z.string().optional(),
  valid_to: z.string().optional(),
  replaced_by: z.object({ id: z.string(), text: z.string() }).strict().optional(),
}).strict()

export type SearchMemory = Readonly<z.infer<typeof SearchMemorySchema>>

/** A passage that many memories were distilled from gives at most this many, the ones closest to the query first. */
export const MAX_MEMORIES_PER_PASSAGE = 5

export type MemorySourceHit = {
  readonly chunkId: string
  readonly entryId: string
  readonly text: string
  /** Set when the hit is a written memory (an Entry with a memory kind), whose text is the statement. */
  readonly memoryKind: string | undefined
  /** The fact the hit was found through, when it came in by the fact projection. */
  readonly factId: string | undefined
  readonly path?: string | undefined
  readonly url?: string | undefined
  readonly occurredAt?: string | undefined
  readonly modifiedAt?: string | undefined
}

/**
 * Which of these Entries are written memories, and of what kind. The ids must already be authorised: this reads one
 * column and judges nothing.
 */
export async function readEntryMemoryKinds(db: Queryable, tenantId: string, entryIds: readonly string[]): Promise<ReadonlyMap<string, string>> {
  if (entryIds.length === 0) return new Map()
  const rows = await db.query<{ readonly id: string; readonly memory_kind: string }>(
    "SELECT id, memory_kind FROM entries WHERE tenant = $1 AND id = ANY($2::text[]) AND memory_kind IS NOT NULL",
    [tenantId, [...entryIds]],
  )
  return new Map(rows.rows.map((row) => [row.id, row.memory_kind]))
}

/** The same sentence whatever its case, spacing or width, so one statement distilled from two Entries is listed once. */
function statementKey(text: string): string {
  return text.normalize("NFKC").replace(/\s+/gu, " ").trim().toLowerCase()
}

function sourceFields(hit: MemorySourceHit): Pick<SearchMemory, "entry_id" | "path" | "url" | "occurred_at" | "modified_at"> {
  return {
    entry_id: hit.entryId,
    ...(hit.path === undefined ? {} : { path: hit.path }),
    ...(hit.url === undefined ? {} : { url: hit.url }),
    ...(hit.occurredAt === undefined ? {} : { occurred_at: hit.occurredAt }),
    ...(hit.modifiedAt === undefined ? {} : { modified_at: hit.modifiedAt }),
  }
}

/**
 * `hits` are the delivered passages in rank order; `read` returns the memories the caller may read (the judgement of
 * `GET /v2/memories/{id}`) and is called once. The result keeps rank order, lists each memory and each sentence once,
 * puts a current value ahead of the value it replaced, and stops at `limit`.
 */
export async function searchMemoriesOf(input: {
  readonly engine: Engine
  readonly query: string
  readonly limit: number
  readonly hits: readonly MemorySourceHit[]
  readonly read: (factIds: readonly string[]) => Promise<ReadonlyMap<string, RoutedMemory>>
}): Promise<readonly SearchMemory[]> {
  const passages = input.hits.filter((hit) => hit.memoryKind === undefined)
  const carried = passages.length === 0 ? new Map<string, readonly string[]>() : await factsCarriedByChunks(input.engine, passages.map((hit) => hit.chunkId))
  const wanted = [...new Set(passages.flatMap((hit) => [...(hit.factId === undefined ? [] : [hit.factId]), ...(carried.get(hit.chunkId) ?? [])]))]
  const readable = wanted.length === 0 ? new Map<string, RoutedMemory>() : await input.read(wanted)
  const terms = lexicalQuery(input.query, undefined, { dropStopwords: true }).terms.map((term) => term.toLowerCase())
  const overlap = (text: string): number => {
    const lowered = text.toLowerCase()
    return terms.filter((term) => lowered.includes(term)).length
  }
  const listed: { readonly memory: SearchMemory }[] = []
  const seenIds = new Set<string>()
  const seenStatements = new Set<string>()
  const add = (memory: SearchMemory): void => {
    // A forget request is listed under `/v2/forget-requests`, not served as a memory: its statement restates what the
    // user asked to forget.
    if (memory.kind === DIRECTIVE_KIND) return
    const key = statementKey(memory.text)
    if (seenIds.has(memory.id) || seenStatements.has(key)) return
    seenIds.add(memory.id)
    seenStatements.add(key)
    listed.push({ memory })
  }
  for (const hit of input.hits) {
    if (hit.memoryKind !== undefined) {
      add({ id: hit.entryId, kind: hit.memoryKind, text: hit.text, ...sourceFields(hit) })
      continue
    }
    const projected = hit.factId === undefined ? undefined : readable.get(hit.factId)
    const others = (carried.get(hit.chunkId) ?? [])
      .flatMap((factId) => factId === hit.factId ? [] : readable.get(factId) ?? [])
      .map((memory) => ({ memory, overlap: overlap(memory.text) }))
      .sort((left, right) => right.overlap - left.overlap)
    // Memories that share words with the query when any do; otherwise all of them: a query in another language, or
    // one matched by meaning, shares none, and an empty answer would be worse than a few short statements.
    const matching = others.some((other) => other.overlap > 0) ? others.filter((other) => other.overlap > 0) : others
    const chosen = [...(projected === undefined ? [] : [projected]), ...matching.map((other) => other.memory)].slice(0, MAX_MEMORIES_PER_PASSAGE)
    for (const memory of chosen) add({ ...memory, ...sourceFields(hit) })
  }
  return currentValuesFirst(listed).slice(0, input.limit).map((item) => item.memory)
}
