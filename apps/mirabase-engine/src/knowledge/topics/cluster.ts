import { graphFromEdges, louvain } from "./louvain.js"
import { adjusted, backgroundSimilarity, centroidOf, dot } from "./vectors.js"

/**
 * Topic planning for one label lane of one Space: pure functions over unit vectors, shared by the runner and the
 * evaluation (`evals/knowledge-topics-v1/`).
 *
 * A unit is one statement: the facts of a Space with the same normalized statement
 * (`statementKeySql`), from one file or several, fold into one unit, whose vector is the statement embedding of its
 * most recent fact. Clustering and matching work on units; members are facts.
 *
 * Full recompute: Louvain warm-started from the previous topics (units keep their previous community unless moving
 * improves modularity) on a k-nearest-neighbour graph (cosine), edge weights rescaled above the lane's background similarity
 * (the median of sampled pairs, capped at `maxBackground`, so the same settings work for embedding models with
 * different anisotropy), Louvain, communities of fewer than
 * `minUnits` units left unassigned. Each new community takes the id of the previous topic it overlaps most (Jaccard of
 * unit keys at least `matchJaccard`, greedy by overlap), so ids survive reclustering; unmatched previous topics retire.
 *
 * Incremental: when a previous generation exists and little changed, previous topics keep their members (minus those
 * gone), and each unassigned unit joins the nearest topic centroid if its adjusted similarity reaches `attachAdjusted`.
 * A full recompute runs instead on the first run, when more than `maxUnassignedShare` of the units would stay
 * unassigned, or when more than `maxChangedShare` of the previous members are gone.
 */

/** One fact of a unit: its id, its source entry and the SHA-256 of its statement as stored. */
export type TopicMember = { readonly factId: string; readonly entryId: string; readonly textKey: string }

export type TopicUnit = {
  /** Statement key: SHA-256 of the normalized statement (`load.ts` `unitKeySql`). */
  readonly key: string
  readonly vector: Float32Array
  /** Facts folded into this unit, most recent first. */
  readonly members: readonly TopicMember[]
}

export type PreviousTopic = {
  readonly id: string
  readonly unitKeys: readonly string[]
}

export type ClusterSettings = {
  readonly k: number
  /** Minimum adjusted edge weight kept in the graph. */
  readonly minEdge: number
  readonly resolution: number
  readonly minUnits: number
  readonly matchJaccard: number
  readonly attachAdjusted: number
  readonly maxUnassignedShare: number
  readonly maxChangedShare: number
  /**
   * Units clustered in one full recompute; the rest attach incrementally. The k-nearest-neighbour graph is quadratic
   * and runs on the worker's event loop: 2,000 units take about 3.5 s on one core (M4), 4,000 about 15 s.
   */
  readonly maxUnits: number
  /**
   * Upper bound of the background similarity. Without it a Space about one subject (every pair similar) would have a
   * background close to its own cohesion, and the graph would fall apart into noise.
   */
  readonly maxBackground: number
  /**
   * Communities whose centroids are this similar (adjusted) are merged after Louvain. A resolution above 1 also splits
   * a uniform group (any clique gains modularity from a split), and this undoes such splits.
   */
  readonly mergeAdjusted: number
  /**
   * Source guard (2026-12-04, after the end-to-end run merged facts of unrelated stories on shared words). An edge
   * between two units with no source file in common must reach this adjusted similarity (at least `minEdge`): facts
   * of different documents join only when their meaning is close, not on a few shared words.
   */
  readonly crossSourceMinEdge: number
  /** Added to the adjusted weight of an edge between units that share a source file (0: no preference). */
  readonly sameSourceBoost: number
}

/**
 * Tuned on the tuning corpora of `evals/knowledge-topics-v1/` (v2, facts) with the deployment's embedding model
 * (DashScope text-embedding-v4, 1,024 dimensions; `run-provider.sh`), then run once on the held-out corpora. With real
 * embeddings, short facts of different documents that share a few words sit close together; the source guard (an edge
 * between units of different files must reach 0.4 adjusted, an edge within a file gains 0.4) keeps unrelated documents
 * apart while a file's facts can still split. The boost was capped at 0.4 before the held-out run. See the README.
 */
export const DEFAULT_CLUSTER_SETTINGS: ClusterSettings = {
  k: 40,
  minEdge: 0.12,
  resolution: 1,
  minUnits: 3,
  matchJaccard: 0.5,
  attachAdjusted: 0.3,
  maxUnassignedShare: 0.15,
  maxChangedShare: 0.3,
  maxUnits: 2_000,
  maxBackground: 0.5,
  mergeAdjusted: 0.8,
  crossSourceMinEdge: 0.4,
  sameSourceBoost: 0.4,
}

/** Statements a topic is named from. Facts are short, so more of them than documents fit a small prompt. */
export const REPRESENTATIVES = 8

export type PlannedTopic = {
  /** Previous topic id, or undefined for a new topic. */
  readonly id: string | undefined
  readonly unitKeys: readonly string[]
  readonly centroid: Float32Array
}

export type LanePlan = {
  readonly mode: "full" | "incremental"
  readonly topics: readonly PlannedTopic[]
  /** Previous topic ids that no new topic continues. */
  readonly retired: readonly string[]
  readonly unassigned: readonly string[]
  readonly background: number
}

/** Edges of the k-nearest-neighbour graph over `vectors`, weights adjusted above `background`. */
export function knnEdges(
  vectors: readonly Float32Array[],
  settings: Pick<ClusterSettings, "k" | "minEdge"> & Partial<Pick<ClusterSettings, "crossSourceMinEdge" | "sameSourceBoost">>,
  background: number,
  /** Source files of each unit (the entry ids of its facts); without them every edge is treated as same-source. */
  sources?: readonly ReadonlySet<string>[],
): [number, number, number][] {
  const n = vectors.length
  const k = Math.min(settings.k, n - 1)
  if (k <= 0) return []
  const edges = new Map<string, [number, number, number]>()
  const sims = new Float64Array(n)
  for (let i = 0; i < n; i += 1) {
    const vi = vectors[i] as Float32Array
    for (let j = 0; j < n; j += 1) sims[j] = j === i ? -Infinity : dot(vi, vectors[j] as Float32Array)
    // Partial selection of the k largest, ties by index.
    const top: number[] = []
    for (let j = 0; j < n; j += 1) {
      if (j === i) continue
      if (top.length < k) {
        top.push(j)
        if (top.length === k) top.sort((a, b) => (sims[b] as number) - (sims[a] as number) || a - b)
        continue
      }
      const last = top[k - 1] as number
      if ((sims[j] as number) > (sims[last] as number)) {
        let at = k - 1
        while (at > 0 && (sims[top[at - 1] as number] as number) < (sims[j] as number)) at -= 1
        top.splice(at, 0, j)
        top.pop()
      }
    }
    if (top.length < k) top.sort((a, b) => (sims[b] as number) - (sims[a] as number) || a - b)
    for (const j of top) {
      const similarity = adjusted(sims[j] as number, background)
      const shared = sources === undefined || sharesSource(sources[i], sources[j])
      const floor = shared ? settings.minEdge : Math.max(settings.minEdge, settings.crossSourceMinEdge ?? settings.minEdge)
      if (similarity < floor) continue
      const weight = similarity + (shared && sources !== undefined ? settings.sameSourceBoost ?? 0 : 0)
      const key = i < j ? `${String(i)}:${String(j)}` : `${String(j)}:${String(i)}`
      const existing = edges.get(key)
      if (existing === undefined || existing[2] < weight) edges.set(key, [Math.min(i, j), Math.max(i, j), weight])
    }
  }
  return [...edges.values()]
}

function sharesSource(a: ReadonlySet<string> | undefined, b: ReadonlySet<string> | undefined): boolean {
  if (a === undefined || b === undefined) return false
  const [small, large] = a.size <= b.size ? [a, b] : [b, a]
  for (const source of small) if (large.has(source)) return true
  return false
}

/** Louvain communities of the units (indices into `units`), largest first, ties by first unit key. */
export function communitiesOf(
  units: readonly TopicUnit[],
  settings: ClusterSettings,
  background: number,
  initial?: Int32Array,
): number[][] {
  const vectors = units.map((unit) => unit.vector)
  const sources = units.map((unit) => new Set(unit.members.map((member) => member.entryId)))
  const graph = graphFromEdges(units.length, knnEdges(vectors, settings, background, sources))
  const membership = louvain(graph, { resolution: settings.resolution, ...(initial === undefined ? {} : { initial }) })
  const groups = new Map<number, number[]>()
  membership.forEach((community, index) => {
    const group = groups.get(community)
    if (group === undefined) groups.set(community, [index])
    else group.push(index)
  })
  return mergeSimilar([...groups.values()], vectors, settings.mergeAdjusted, background).sort((a, b) => b.length - a.length
    || ((units[a[0] as number] as TopicUnit).key < (units[b[0] as number] as TopicUnit).key ? -1 : 1))
}

/** Merges groups whose centroids reach `threshold` (adjusted), most similar pair first, until no pair does. */
function mergeSimilar(groups: number[][], vectors: readonly Float32Array[], threshold: number, background: number): number[][] {
  let current = groups.map((group) => ({ members: group, centroid: centroidOf(group.map((index) => vectors[index] as Float32Array)) }))
  for (;;) {
    let best: [number, number, number] | undefined
    for (let i = 0; i < current.length; i += 1) {
      for (let j = i + 1; j < current.length; j += 1) {
        const a = current[i]?.centroid
        const b = current[j]?.centroid
        if (a === undefined || b === undefined) continue
        const score = adjusted(dot(a, b), background)
        if (score >= threshold && (best === undefined || score > best[2])) best = [i, j, score]
      }
    }
    if (best === undefined) return current.map((group) => group.members)
    const [i, j] = best
    const members = [...(current[i]?.members ?? []), ...(current[j]?.members ?? [])].sort((a, b) => a - b)
    current = [
      ...current.filter((_, index) => index !== i && index !== j),
      { members, centroid: centroidOf(members.map((index) => vectors[index] as Float32Array)) },
    ]
  }
}

function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  let inter = 0
  for (const key of a) if (b.has(key)) inter += 1
  const union = a.size + b.size - inter
  return union === 0 ? 0 : inter / union
}

/**
 * Greedy matching of new communities to previous topics: all pairs with Jaccard at least `threshold`, highest first
 * (ties by previous id, then community index), each side used once. Returns community index -> previous id.
 */
export function matchCommunities(
  communities: readonly (readonly string[])[],
  previous: readonly PreviousTopic[],
  threshold: number,
): Map<number, string> {
  const sets = communities.map((keys) => new Set(keys))
  const pairs: { readonly community: number; readonly id: string; readonly score: number }[] = []
  for (const topic of previous) {
    const old = new Set(topic.unitKeys)
    sets.forEach((set, community) => {
      const score = jaccard(set, old)
      if (score >= threshold) pairs.push({ community, id: topic.id, score })
    })
  }
  pairs.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0) || a.community - b.community)
  const matched = new Map<number, string>()
  const used = new Set<string>()
  for (const pair of pairs) {
    if (matched.has(pair.community) || used.has(pair.id)) continue
    matched.set(pair.community, pair.id)
    used.add(pair.id)
  }
  return matched
}

function centroidOfKeys(keys: readonly string[], byKey: ReadonlyMap<string, TopicUnit>): Float32Array | undefined {
  return centroidOf(keys.flatMap((key) => {
    const unit = byKey.get(key)
    return unit === undefined ? [] : [unit.vector]
  }))
}

function sortedKeys(keys: Iterable<string>): string[] {
  return [...keys].sort()
}

function fullPlan(units: readonly TopicUnit[], previous: readonly PreviousTopic[], settings: ClusterSettings, background: number): LanePlan {
  // Units beyond the cap are clustered incrementally; the cap keeps the most recent units, which the caller orders
  // first, and the order inside the clustered set is by key so the result does not depend on recency ties.
  const clustered = units.slice(0, settings.maxUnits).slice().sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
  const rest = units.slice(settings.maxUnits)
  // Warm start from the previous topics, so a full recompute keeps what the graph still supports.
  const previousOf = new Map<string, number>()
  previous.forEach((topic, index) => { for (const key of topic.unitKeys) previousOf.set(key, index) })
  const initial = previous.length === 0 ? undefined : Int32Array.from(clustered, (unit) => previousOf.get(unit.key) ?? -1)
  const groups = communitiesOf(clustered, settings, background, initial)
    .filter((group) => group.length >= settings.minUnits)
    .map((group) => sortedKeys(group.map((index) => (clustered[index] as TopicUnit).key)))
  const byKey = new Map(units.map((unit) => [unit.key, unit]))
  const matched = matchCommunities(groups, previous, settings.matchJaccard)
  let topics: PlannedTopic[] = groups.flatMap((keys, index) => {
    const centroid = centroidOfKeys(keys, byKey)
    return centroid === undefined ? [] : [{ id: matched.get(index), unitKeys: keys, centroid }]
  })
  const assigned = new Set(topics.flatMap((topic) => topic.unitKeys))
  const leftover = rest.filter((unit) => !assigned.has(unit.key))
  topics = attach(topics, leftover, settings, background, byKey)
  const inTopics = new Set(topics.flatMap((topic) => topic.unitKeys))
  const kept = new Set(topics.flatMap((topic) => (topic.id === undefined ? [] : [topic.id])))
  return {
    mode: "full",
    topics,
    retired: previous.filter((topic) => !kept.has(topic.id)).map((topic) => topic.id).sort(),
    unassigned: sortedKeys(units.filter((unit) => !inTopics.has(unit.key)).map((unit) => unit.key)),
    background,
  }
}

/** Adds each unit to the nearest topic whose centroid is close enough; centroids are not moved during the pass. */
function attach(
  topics: readonly PlannedTopic[],
  units: readonly TopicUnit[],
  settings: ClusterSettings,
  background: number,
  byKey: ReadonlyMap<string, TopicUnit>,
): PlannedTopic[] {
  if (topics.length === 0 || units.length === 0) return [...topics]
  const additions = topics.map(() => [] as string[])
  for (const unit of units) {
    let best = -1
    let bestScore = -Infinity
    topics.forEach((topic, index) => {
      const score = dot(unit.vector, topic.centroid)
      if (score > bestScore) {
        best = index
        bestScore = score
      }
    })
    if (best >= 0 && adjusted(bestScore, background) >= settings.attachAdjusted) additions[best]?.push(unit.key)
  }
  return topics.map((topic, index) => {
    const added = additions[index] ?? []
    if (added.length === 0) return topic
    const keys = sortedKeys([...topic.unitKeys, ...added])
    return { ...topic, unitKeys: keys, centroid: centroidOfKeys(keys, byKey) ?? topic.centroid }
  })
}

/**
 * Plans one lane. `units` must be ordered most recent first (the full recompute keeps the first `maxUnits`); `previous`
 * are the lane's live topics with their current member units.
 */
export function planLane(
  units: readonly TopicUnit[],
  previous: readonly PreviousTopic[],
  settings: ClusterSettings = DEFAULT_CLUSTER_SETTINGS,
): LanePlan {
  const background = Math.min(settings.maxBackground, backgroundSimilarity(units.slice(0, settings.maxUnits).map((unit) => unit.vector)))
  if (units.length === 0) {
    return { mode: "full", topics: [], retired: previous.map((topic) => topic.id).sort(), unassigned: [], background }
  }
  if (previous.length === 0) return fullPlan(units, previous, settings, background)
  const byKey = new Map(units.map((unit) => [unit.key, unit]))
  const previousKeys = previous.flatMap((topic) => topic.unitKeys)
  const gone = previousKeys.filter((key) => !byKey.has(key)).length
  if (previousKeys.length === 0 || gone / previousKeys.length > settings.maxChangedShare) {
    return fullPlan(units, previous, settings, background)
  }
  // Previous topics minus the units that are gone; a topic that falls below the minimum retires.
  const surviving: PlannedTopic[] = []
  const retired: string[] = []
  for (const topic of previous) {
    const keys = sortedKeys(topic.unitKeys.filter((key) => byKey.has(key)))
    const centroid = centroidOfKeys(keys, byKey)
    if (keys.length < settings.minUnits || centroid === undefined) retired.push(topic.id)
    else surviving.push({ id: topic.id, unitKeys: keys, centroid })
  }
  const member = new Set(surviving.flatMap((topic) => topic.unitKeys))
  const loose = units.filter((unit) => !member.has(unit.key))
  const topics = attach(surviving, loose, settings, background, byKey)
  const inTopics = new Set(topics.flatMap((topic) => topic.unitKeys))
  const unassigned = sortedKeys(units.filter((unit) => !inTopics.has(unit.key)).map((unit) => unit.key))
  if (unassigned.length / units.length > settings.maxUnassignedShare) return fullPlan(units, previous, settings, background)
  return { mode: "incremental", topics, retired: retired.sort(), unassigned, background }
}

/**
 * The representatives of a topic: up to `count` units nearest the centroid (ties by key), each as its first fact.
 * These are the inputs of the topic's name.
 */
export function representativesOf(
  topic: Pick<PlannedTopic, "unitKeys" | "centroid">,
  byKey: ReadonlyMap<string, TopicUnit>,
  count = REPRESENTATIVES,
): TopicUnit[] {
  return topic.unitKeys
    .flatMap((key) => {
      const unit = byKey.get(key)
      return unit === undefined ? [] : [{ unit, score: dot(unit.vector, topic.centroid) }]
    })
    .sort((a, b) => b.score - a.score || (a.unit.key < b.unit.key ? -1 : 1))
    .slice(0, count)
    .map((item) => item.unit)
}
