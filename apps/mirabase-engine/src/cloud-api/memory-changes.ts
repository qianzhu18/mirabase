import { z } from "zod"

import { answerMasksSecrets } from "../memory/capability-switches.js"
import { maskedMemoryJson } from "./evidence-masking.js"
import { attributePredecessorsOf } from "../consolidation/attribute-revision.js"
import type { Engine } from "../engine.js"
import type { AuthContext } from "../access/auth/index.js"
import { listDeveloperMemories, readConfirmedFactMemories, readEarlierSameStatements } from "./memory-view.js"
import { scopeEngine } from "../access/tenant-scope.js"

/**
 * What distilling one conversation batch changed in memory (`Prefer: wait=N; for=memories` on ingest, and
 * `GET /v2/entries/{id}/processing?include=memory_changes`).
 *
 * It is read from what distillation left behind, not recorded while distilling, so it costs nothing on the write
 * path and reads the same whenever it is asked for:
 * - `unchanged`: the Space already had a memory saying the same sentence, distilled from another Entry. The item is
 *   that existing memory.
 * - `updated`: the memory is the new value of an attribute (an attribute revision edge), and `replaces` is the value
 *   it took over from. Edges exist only where evidence distillation is on; elsewhere a new value reads as `added`.
 * - `added`: everything else.
 * Every memory passes the caller's visibility (`/v2/memories`), including the replaced one.
 */
export const MEMORY_CHANGE_EVENTS = ["added", "updated", "unchanged"] as const

export const MemoryChangeSchema = z.object({
  event: z.enum(MEMORY_CHANGE_EVENTS),
  id: z.string(),
  kind: z.string(),
  text: z.string(),
  status: z.enum(["candidate", "confirmed"]),
  replaces: z.object({ id: z.string(), text: z.string() }).strict().optional(),
}).strict()

export type MemoryChange = Readonly<z.infer<typeof MemoryChangeSchema>>

/** One conversation batch distils to far fewer memories than this; a longer list is cut here. */
export const MEMORY_CHANGES_MAX = 200

export async function readMemoryChanges(engine: Engine, auth: AuthContext, entryId: string): Promise<readonly MemoryChange[]> {
  const { data } = await listDeveloperMemories(engine, auth, { limit: MEMORY_CHANGES_MAX, entryId })
  // Oldest first: the order the batch stated them in, as far as creation order tells.
  const mine = data.filter((memory) => memory.entry_id === entryId && memory.id !== entryId).reverse()
  const spaceId = mine[0]?.space_id
  if (spaceId === undefined) return []
  const existing = await readEarlierSameStatements(engine, auth, { spaceId, entryId, texts: mine.map((memory) => memory.text) })
  const fresh = mine.filter((memory) => !existing.has(memory.text))
  const edges = await attributePredecessorsOf(scopeEngine(engine, auth).db, auth.tenant_id, fresh.map((memory) => memory.id))
  // A value the same batch stated earlier was never a memory before this batch, so it is not what was "updated".
  const outside = edges.filter((edge) => !mine.some((memory) => memory.id === edge.factId))
  const replaced = await readConfirmedFactMemories(engine, auth, outside.map((edge) => edge.factId))
  // An edit of a file replaces a memory of the same Entry (`supersedes`, `editReplacements`): the old one is listed
  // as superseded. Read only when this Entry has such a replacement.
  const edited = mine.some((memory) => memory.supersedes !== undefined)
    ? new Map((await listDeveloperMemories(engine, auth, { limit: MEMORY_CHANGES_MAX, entryId, status: "superseded" })).data
      .map((memory) => [memory.id, memory] as const))
    : new Map<string, never>()
  // The statements leave the process with credentials masked, as answers do (`maskedMemoryJson`).
  return maskedMemoryJson(mine.flatMap((memory): MemoryChange[] => {
    if (memory.status !== "candidate" && memory.status !== "confirmed") return []
    const same = existing.get(memory.text)
    if (same !== undefined && (same.status === "candidate" || same.status === "confirmed")) {
      return [{ event: "unchanged", id: same.id, kind: same.kind, text: same.text, status: same.status }]
    }
    // Several edges into one value: the most recent of the values it replaced.
    const previous = outside
      .filter((edge) => edge.successorFactId === memory.id && replaced.has(edge.factId))
      .sort((left, right) => right.since.localeCompare(left.since))
      .map((edge) => replaced.get(edge.factId))[0] ?? (memory.supersedes === undefined ? undefined : edited.get(memory.supersedes))
    const base = { id: memory.id, kind: memory.kind, text: memory.text, status: memory.status }
    return [previous === undefined ? { event: "added", ...base } : { event: "updated", ...base, replaces: { id: previous.id, text: previous.text } }]
  }), answerMasksSecrets(engine.env))
}
