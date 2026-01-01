/**
 * In-process LRU cache for query embeddings.
 *
 * Every recall embeds the question first, which is a network round trip that counts against quota. The same query
 * repeats often (pagination, filters, `recall` followed by `answer`, retries), and the embedding of the same input is
 * deterministic.
 *
 * The key is `(model, query text)`. Without the model, a model change or a dual run would return a vector from another
 * vector space, with no error and silently noisy recall.
 *
 * Sharing one cache across tenants is safe for content: a hit requires the caller to supply the identical query text
 * and returns only that text's vector, which is a function of the text and not tenant content. The capacity is
 * deliberately small (256): it covers short-term repeats and is not a query history.
 *
 * Timing is a side channel: a hit skips a model round trip, so whoever shares a partition can test whether another
 * caller sent an exact sentence among the last 256 queries, from the response time alone (and managers also see the
 * `embed` stage duration in traces). The developer API therefore partitions by credential, not only by tenant
 * (`queryEmbeddingPartition`): tenant, principal and key. A key narrowed to one Space or one metadata scope then cannot
 * learn what an unnarrowed key, or another member, of the same account asked; the context planner cache is partitioned
 * the same way for the same reason (`context-router/planner.ts`). Retries, pagination and search followed by answer
 * with one key still hit. `/v1` (`recall.ts`) passes no partition and still shares across tenants; the two key forms
 * cannot collide.
 */

/**
 * The partition of a developer API caller: tenant, principal and key id (a console session or OIDC identity has no key
 * and gets the principal's partition). Length-prefixed, so no two credentials share a partition.
 */
export function queryEmbeddingPartition(auth: {
  readonly tenant_id: string
  readonly principal_id: string
  readonly api_key?: { readonly key_id: string }
}): string {
  return [auth.tenant_id, auth.principal_id, auth.api_key?.key_id ?? ""].map((part) => `${String(part.length)}:${part}`).join("")
}

/**
 * Capacity. 256 entries × 1024 float dimensions ≈ 1 MB: enough for repeats within a session without holding much
 * memory.
 */
export const QUERY_EMBEDDING_CACHE_CAPACITY = 256

/**
 * Only successful embeddings are cached. A failure is transient (network, rate limit); caching it would turn one glitch
 * into hundreds of degraded recalls.
 */
type CacheEntry = readonly number[]

/**
 * The LRU uses `Map` insertion order: a hit is deleted and reinserted to move it to the end, and on overflow the first
 * key from `keys().next()` is evicted. The specification guarantees `Map` iteration in insertion order.
 */
const cache = new Map<string, CacheEntry>()

function keyFor(model: string, query: string, partition?: string): string {
  // Length-prefixed instead of concatenated: otherwise `a` + ` b` and `a ` + `b` share a key. Partitioned keys start
  // with `t` and unpartitioned keys with a digit, so they cannot collide.
  const unpartitioned = `${model.length}:${model} ${query}`
  return partition === undefined ? unpartitioned : `t${partition.length}:${partition} ${unpartitioned}`
}

export function readCachedQueryEmbedding(model: string, query: string, partition?: string): CacheEntry | undefined {
  const key = keyFor(model, query, partition)
  const hit = cache.get(key)
  if (hit === undefined) return undefined
  // A hit refreshes its recency.
  cache.delete(key)
  cache.set(key, hit)
  return hit
}

export function writeCachedQueryEmbedding(model: string, query: string, embedding: CacheEntry, partition?: string): void {
  const key = keyFor(model, query, partition)
  cache.delete(key)
  cache.set(key, embedding)
  while (cache.size > QUERY_EMBEDDING_CACHE_CAPACITY) {
    const oldest = cache.keys().next()
    if (oldest.done === true) break
    cache.delete(oldest.value)
  }
}

/** In-flight embedding requests by the same key. Used only by `embedQueryShared`. */
const inFlight = new Map<string, Promise<CacheEntry | undefined>>()

type QueryEmbedder = { readonly model: string; embed(texts: readonly string[], kind: "query", signal?: AbortSignal): Promise<readonly (readonly number[])[]> }

/**
 * Returns the embedding of a query: from the cache, else from an identical in-flight request, else by sending one.
 * Developer API retrieval uses it (`sharedQueryEmbedding` of `collectCloudCandidates`) so that search followed by
 * answer, retries and pagination do not each embed the same query. Search also starts it while reading the fresh buffer
 * (`developer-retrieval-routes.ts`), and the main retrieval then awaits the same request.
 *
 * A failed embedding (upstream error or empty result) is `undefined` or a thrown error, passed to the caller unchanged
 * and not cached. When an awaited request sent by another caller fails (that caller may have canceled it), one more
 * request is sent: another caller's cancellation must not degrade this one.
 *
 * `partition`: the cache and in-flight requests are shared only within one partition (the developer API passes
 * `queryEmbeddingPartition`; see the file header).
 */
export async function embedQueryShared(embedder: QueryEmbedder, query: string, signal?: AbortSignal, partition?: string): Promise<CacheEntry | undefined> {
  const cached = readCachedQueryEmbedding(embedder.model, query, partition)
  if (cached !== undefined) return cached
  const key = keyFor(embedder.model, query, partition)
  const pending = inFlight.get(key)
  if (pending !== undefined) {
    const shared = await pending.catch(() => undefined)
    if (shared !== undefined || signal?.aborted === true) return shared
  }
  const started = embedder.embed([query], "query", signal).then(([embedding]) => {
    if (embedding !== undefined) writeCachedQueryEmbedding(embedder.model, query, embedding, partition)
    return embedding
  })
  inFlight.set(key, started)
  const forget = (): void => { if (inFlight.get(key) === started) inFlight.delete(key) }
  started.then(forget, forget)
  return started
}

/**
 * Sends the query embedding before the main retrieval starts (while developer API retrieval reads the fresh buffer).
 * The main retrieval then awaits the same request through `embedQueryShared`.
 *
 * The returned `cancel` is for a main retrieval that fails before it starts: otherwise the request would run until the
 * upstream answers, wasting embedding quota and a connection. The request is also canceled when the caller's request is
 * canceled. Do not call `cancel` after the main retrieval has started: the main retrieval is waiting for this request.
 * It cancels only a request it sent itself; when waiting on another caller's request, canceling only stops the wait.
 */
export function startEarlyQueryEmbedding(embedder: QueryEmbedder, query: string, signal?: AbortSignal, partition?: string): { readonly cancel: () => void } {
  const own = new AbortController()
  const cancel = (): void => { own.abort() }
  if (signal?.aborted === true) own.abort()
  else signal?.addEventListener("abort", cancel, { once: true })
  void embedQueryShared(embedder, query, own.signal, partition)
    .catch(() => undefined)
    .finally(() => { signal?.removeEventListener("abort", cancel) })
  return { cancel }
}

/** Tests only: clears the cache so that cases do not affect each other. */
export function clearQueryEmbeddingCache(): void {
  cache.clear()
  inFlight.clear()
}

/** For tests and diagnostics only. */
export function queryEmbeddingCacheSize(): number {
  return cache.size
}
