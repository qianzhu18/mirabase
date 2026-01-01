import type { AuthContext } from "../access/auth/model.js"
import { scopeEngine } from "../access/tenant-scope.js"
import { embedderDimensions } from "../adapters/embedding.js"
import { log } from "../observability/logger.js"
import { runWithProviderStage } from "../observability/provider-calls.js"
import type { MemoryContextSection } from "../contracts/memory-context-contract.js"
import type { Engine } from "../engine.js"
import { readCueVectors } from "../memory/applicability-cue-embeddings.js"
import { sensitiveAccountMemoryCategory } from "../memory-store/sensitivity.js"
import { referenceCenter, REFERENCE_REQUESTS, selectTaskMemories, type TaskMemoryCandidate, type Vector } from "./applicable-memory.js"
import type { VisibleMemories, VisibleMemory } from "./memory-fusion-read.js"

/**
 * The reader's memories that apply to a task (`applicable-memory.ts` decides which), for the context pack's
 * `memory_for_task` block. Who may see what is the memory view's own read (`readVisibleMemories`; the router reads it
 * once for both), so the two cannot differ; on top of it:
 * - only confirmed memories: an unconfirmed usage signal is not offered as something the person said;
 * - no account memory for a delegated caller: an agent acting for the person gets the
 *   Space's agent and project memories, not the person's private ones;
 * - the meta kinds that steer the product (`ask_less`, `first_screen_pin`) are not memories about the person.
 * Unlike the view, commitments are offered: "I promised Lea the slides by Friday" applies to "plan my week".
 *
 * The dense channel needs the task's vector, the reference center for the same model and the memories' stored vectors;
 * without any of them (the `fast` tier, an embedding failure, a failed vector read) the read still runs on the lexical
 * channel and says so in its rules. The block is optional, so none of these fails the pack.
 */

export type TaskMemoryRead = {
  /** Strongest first. The same shape as the memory view's sections. */
  readonly sections: readonly MemoryContextSection[]
  /** Chosen without the dense channel although there was something to choose from. */
  readonly lexicalOnly: boolean
}

/** Kinds that steer the product rather than describe the person; never offered for a task. */
const META_KINDS: ReadonlySet<string> = new Set(["ask_less", "first_screen_pin"])

function keyOf(section: MemoryContextSection): string | undefined {
  const ref = section.source_ref
  return ref.memory_id ?? ref.entry_id ?? undefined
}

function offered(memory: VisibleMemory, auth: AuthContext): boolean {
  const { item } = memory
  if (item.status !== "active" || item.source === "usage") return false
  if (item.source === "account" && auth.delegation !== undefined) return false
  return !META_KINDS.has(item.kind) && item.text.trim().length > 0
}

/** In effect at `now`: not replaced, already valid, not yet expired. */
function inEffect(item: VisibleMemory["item"], now: number): boolean {
  if (item.superseded) return false
  if (Date.parse(item.source_ref.valid_from) > now) return false
  return item.valid_until === undefined || Date.parse(item.valid_until) > now
}

export async function taskMemoriesOf(engine: Engine, auth: AuthContext, input: {
  readonly task: string
  /** `readVisibleMemories` for the same caller and Spaces. */
  readonly visible: VisibleMemories
  /** The task's query embedding, of `engine.embedder.model`. Undefined: lexical channel only. */
  readonly taskVector?: Vector | undefined
  /** The request's signal: the read stops waiting for the reference center when it aborts (`CENTER_WAIT_MS`). */
  readonly signal?: AbortSignal | undefined
  /** `referenceCenterFor(engine)` taken early by the caller, so the center is embedded while the task is; else taken here. */
  readonly center?: ReferenceCenter | undefined
}): Promise<TaskMemoryRead> {
  const { memories, observedAt } = input.visible
  const visible = memories.filter((memory) => offered(memory, auth)).flatMap((memory) => {
    const key = keyOf(memory.item)
    return key === undefined ? [] : [{ ...memory, key }]
  })
  // One memory per key: an account memory can be listed once per claim it is held under.
  const unique = [...new Map(visible.map((memory) => [memory.key, memory])).values()]
  const pickable = unique.filter((memory) => inEffect(memory.item, observedAt))
  const center = input.taskVector === undefined || pickable.length === 0 ? undefined
    : await centerWithin(input.center ?? referenceCenterFor(engine), input.signal)
  // A center of another dimension is of another model: no dense channel rather than an uncentered one.
  const centered = input.taskVector !== undefined && center !== undefined && center.length === input.taskVector.length
  const vectors = centered ? await memoryVectorsOrNone(engine, auth, pickable.flatMap((memory) => memory.vectorVersionId ?? [])) : undefined
  const dense = vectors !== undefined
  const candidates: TaskMemoryCandidate[] = unique.map((memory) => ({
    key: memory.key,
    text: memory.item.text,
    sensitive: memory.item.sensitive || sensitiveAccountMemoryCategory(memory.item.text) !== null,
    pickable: inEffect(memory.item, observedAt),
    vectors: memory.vectorVersionId === null ? [] : vectors?.get(memory.vectorVersionId) ?? [],
  }))
  const picks = selectTaskMemories({ task: input.task, candidates, ...(centered && dense ? { taskVector: input.taskVector, center } : {}) })
  const byKey = new Map(unique.map((memory) => [memory.key, memory.item]))
  const sections = picks.flatMap((pick) => {
    const found = byKey.get(pick.key)
    if (found === undefined) return []
    const { status: _status, pinned: _pinned, sensitive: _sensitive, superseded: _superseded, ...section } = found
    return [section]
  })
  return { sections, lexicalOnly: pickable.length > 0 && !dense }
}

/**
 * Whether every delivered task memory is still one the caller may see, in effect and worded the same, in a newer read
 * (`confirmStillAuthorized` of the router). Whether it still applies is not asked again: that is a judgment, not
 * authorization.
 */
export function taskMemoriesStillHeld(sections: readonly MemoryContextSection[], visible: VisibleMemories, auth: AuthContext): boolean {
  const current = new Map(visible.memories.filter((memory) => offered(memory, auth) && inEffect(memory.item, visible.observedAt))
    .flatMap((memory) => { const key = keyOf(memory.item); return key === undefined ? [] : [[key, memory.item] as const] }))
  return sections.every((section) => {
    const key = keyOf(section)
    const now = key === undefined ? undefined : current.get(key)
    return now !== undefined && now.text === section.text && now.kind === section.kind
  })
}

/** `readMemoryVectors` of the engine's model, or undefined when the read fails: the block then chooses on words only. */
async function memoryVectorsOrNone(engine: Engine, auth: AuthContext, versionIds: readonly string[]): Promise<ReadonlyMap<string, readonly Vector[]> | undefined> {
  try {
    return await readMemoryVectors(engine, auth, engine.embedder.model, versionIds)
  } catch (error: unknown) {
    log.warn("context.task_memory_vectors_failed", { error: error instanceof Error ? error.name : "unknown" })
    return undefined
  }
}

/** The text vector and cue vectors of each version, of `model`; versions without any are absent. */
async function readMemoryVectors(engine: Engine, auth: AuthContext, model: string, versionIds: readonly string[]): Promise<ReadonlyMap<string, readonly Vector[]>> {
  if (versionIds.length === 0) return new Map()
  const db = scopeEngine(engine, auth).db
  const [texts, cues] = await Promise.all([
    db.query<{ readonly version_id: string; readonly vec_f32: readonly number[] }>(
      "SELECT version_id, vec_f32 FROM doc_embeddings WHERE model = $1 AND version_id = ANY($2::text[]) AND vec_f32 IS NOT NULL",
      [model, versionIds],
    ),
    readCueVectors(db, versionIds, model),
  ])
  const vectors = new Map<string, Vector[]>()
  for (const row of texts.rows) vectors.set(row.version_id, [row.vec_f32])
  for (const [versionId, list] of cues) vectors.set(versionId, [...(vectors.get(versionId) ?? []), ...list])
  return vectors
}

/**
 * The reference center of each embedding model (`referenceCenter` of `REFERENCE_REQUESTS`), embedded once per process,
 * model and dimension: forty short texts, the first time a task memory read needs it. A failure is kept for a minute,
 * so a provider outage costs one attempt a minute rather than one per request, and the read meanwhile runs lexical
 * only.
 *
 * Only the request that starts the embedding waits for it, at most `CENTER_WAIT_MS`; one that finds it still running
 * goes on lexical only at once, so a slow or hanging provider costs one request two seconds, not every request in the
 * window. The embedding goes on for the requests after it either way.
 *
 * The center is the process's, not a tenant's: the embedder has no per-tenant limit, so whose request starts it changes
 * nothing but the tenant its provider-call rows are recorded under.
 */
export type ReferenceCenter =
  | { readonly settled: true; readonly center: Vector | undefined }
  | { readonly settled: false; readonly pending: Promise<Vector | undefined>; readonly started: boolean }

type KnownCenter = { readonly center: Vector | undefined }
const known = new Map<string, KnownCenter>()
const embedding = new Map<string, Promise<Vector | undefined>>()
/** Bumped by `clearReferenceCentersForTests`, so an embedding from before the clear does not record its result. */
let generation = 0
const CENTER_RETRY_MS = 60_000
const CENTER_TIMEOUT_MS = 30_000
const CENTER_WAIT_MS = 2_000

export function referenceCenterFor(engine: Engine): ReferenceCenter {
  const key = `${engine.embedder.model}\0${String(embedderDimensions(engine.embedder))}`
  const done = known.get(key)
  if (done !== undefined) return { settled: true, center: done.center }
  const running = embedding.get(key)
  if (running !== undefined) return { settled: false, pending: running, started: false }
  const startedIn = generation
  // Recorded like the task's own embedding: a query embedding of the context route. In an executor, so an embedder that
  // throws rather than rejects fails the center too, not the caller.
  const pending = new Promise<readonly Vector[]>((resolve) => {
    resolve(runWithProviderStage("embed_query", () => engine.embedder.embed(REFERENCE_REQUESTS, "query", AbortSignal.timeout(CENTER_TIMEOUT_MS))))
  })
    .then((vectors) => vectors.length === REFERENCE_REQUESTS.length ? referenceCenter(vectors) : undefined, () => undefined)
    .then((center) => {
      if (startedIn !== generation) return center
      embedding.delete(key)
      const entry: KnownCenter = { center }
      known.set(key, entry)
      if (center === undefined) setTimeout(() => { if (known.get(key) === entry) known.delete(key) }, CENTER_RETRY_MS).unref()
      return center
    })
  embedding.set(key, pending)
  return { settled: false, pending, started: true }
}

/** The center a request may use: a known one, or the one it started once it arrives within `CENTER_WAIT_MS`. */
async function centerWithin(reference: ReferenceCenter, signal: AbortSignal | undefined): Promise<Vector | undefined> {
  if (reference.settled) return reference.center
  if (!reference.started) return undefined
  return untilAborted(reference.pending, AbortSignal.any([...(signal === undefined ? [] : [signal]), AbortSignal.timeout(CENTER_WAIT_MS)]))
}

/** `promise`, or undefined once `signal` aborts first. The promise itself goes on (it never rejects). */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  if (signal.aborted) return Promise.resolve(undefined)
  return new Promise((resolve) => {
    const onAbort = (): void => resolve(undefined)
    signal.addEventListener("abort", onAbort, { once: true })
    const settle = (value: T | undefined): void => { signal.removeEventListener("abort", onAbort); resolve(value) }
    promise.then(settle, () => settle(undefined))
  })
}

/** Tests only: forgets the reference centers, so a case's fake embedder is asked again. */
export function clearReferenceCentersForTests(): void {
  generation += 1
  known.clear()
  embedding.clear()
}
