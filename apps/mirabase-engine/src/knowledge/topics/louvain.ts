/**
 * Louvain community detection on a weighted undirected graph (Blondel et al. 2008), with a resolution parameter.
 * Deterministic: nodes are visited in index order and ties keep the current community or take the lowest id, so the
 * same graph always gives the same partition. Pure TypeScript, no dependency.
 *
 * Representation: `weights[i]` maps neighbor `j` to the ordered-pair weight A_ij (symmetric). After aggregation a
 * community's internal weight is the diagonal A_CC (twice the internal edge weight). The degree of a node is its row
 * sum including the diagonal, and 2m is the sum of degrees.
 */

export type WeightedGraph = {
  readonly size: number
  /** One map per node: neighbor index -> weight (> 0). Must be symmetric; a node may list itself (aggregated). */
  readonly weights: readonly ReadonlyMap<number, number>[]
}

export type LouvainOptions = {
  /** Modularity resolution; above 1 gives smaller communities. */
  readonly resolution?: number
  readonly maxLevels?: number
  readonly maxSweeps?: number
  /**
   * Warm start: the community of each node before the first level (equal numbers mean the same community; a negative
   * number means a community of its own). Nodes still move one by one, so a stale grouping is undone where the graph
   * disagrees; where it agrees, the previous partition (and therefore topic ids) survives a full recompute.
   */
  readonly initial?: Int32Array
}

/** Builds a graph from undirected edges; repeated edges add up. */
export function graphFromEdges(size: number, edges: readonly (readonly [number, number, number])[]): WeightedGraph {
  const weights = Array.from({ length: size }, () => new Map<number, number>())
  for (const [i, j, w] of edges) {
    if (!(w > 0) || i === j) continue
    weights[i]?.set(j, (weights[i]?.get(j) ?? 0) + w)
    weights[j]?.set(i, (weights[j]?.get(i) ?? 0) + w)
  }
  return { size, weights }
}

function degreesOf(graph: WeightedGraph): Float64Array {
  const degrees = new Float64Array(graph.size)
  graph.weights.forEach((row, i) => {
    let sum = 0
    for (const w of row.values()) sum += w
    degrees[i] = sum
  })
  return degrees
}

/** One local-moving phase. Returns the community of every node (renumbered 0..k-1 in first-seen order) and whether any node moved. */
function localMoving(graph: WeightedGraph, resolution: number, maxSweeps: number, initial?: Int32Array): { readonly community: Int32Array; readonly moved: boolean } {
  const n = graph.size
  const degrees = degreesOf(graph)
  let total = 0
  for (const degree of degrees) total += degree
  const community = new Int32Array(n)
  const tot = new Float64Array(n)
  const seeded = new Map<number, number>()
  for (let i = 0; i < n; i += 1) {
    const start = initial?.[i] ?? -1
    // A seeded community takes the index of its first node, so ids stay within 0..n-1.
    if (start >= 0 && !seeded.has(start)) seeded.set(start, i)
    community[i] = start >= 0 ? seeded.get(start) as number : i
  }
  for (let i = 0; i < n; i += 1) tot[community[i] as number] = (tot[community[i] as number] as number) + (degrees[i] as number)
  let movedAny = initial !== undefined && seeded.size > 0
  if (total <= 0) return { community, moved: false }
  const links = new Map<number, number>()
  for (let sweep = 0; sweep < maxSweeps; sweep += 1) {
    let moved = false
    for (let i = 0; i < n; i += 1) {
      const ki = degrees[i] as number
      if (ki <= 0) continue
      const own = community[i] as number
      links.clear()
      for (const [j, w] of graph.weights[i] as ReadonlyMap<number, number>) {
        if (j === i) continue
        const c = community[j] as number
        links.set(c, (links.get(c) ?? 0) + w)
      }
      tot[own] = (tot[own] as number) - ki
      const gainOf = (c: number): number => (links.get(c) ?? 0) - (resolution * (tot[c] as number) * ki) / total
      let best = own
      let bestGain = gainOf(own)
      const candidates = [...links.keys()].sort((a, b) => a - b)
      for (const c of candidates) {
        const gain = gainOf(c)
        if (gain > bestGain + 1e-12) {
          best = c
          bestGain = gain
        }
      }
      tot[best] = (tot[best] as number) + ki
      if (best !== own) {
        community[i] = best
        moved = true
        movedAny = true
      }
    }
    if (!moved) break
  }
  // Renumber in order of first appearance.
  const renumber = new Map<number, number>()
  for (let i = 0; i < n; i += 1) {
    const c = community[i] as number
    if (!renumber.has(c)) renumber.set(c, renumber.size)
    community[i] = renumber.get(c) as number
  }
  return { community, moved: movedAny }
}

function aggregate(graph: WeightedGraph, community: Int32Array): WeightedGraph {
  let size = 0
  for (const c of community) size = Math.max(size, c + 1)
  const weights = Array.from({ length: size }, () => new Map<number, number>())
  graph.weights.forEach((row, i) => {
    const ci = community[i] as number
    for (const [j, w] of row) {
      const cj = community[j] as number
      weights[ci]?.set(cj, (weights[ci]?.get(cj) ?? 0) + w)
    }
  })
  return { size, weights }
}

/**
 * Returns the community index of every node. Isolated nodes (no edges) are their own communities.
 */
export function louvain(graph: WeightedGraph, options: LouvainOptions = {}): Int32Array {
  const resolution = options.resolution ?? 1
  const maxLevels = options.maxLevels ?? 10
  const maxSweeps = options.maxSweeps ?? 50
  let membership = new Int32Array(graph.size)
  for (let i = 0; i < graph.size; i += 1) membership[i] = i
  let current = graph
  for (let level = 0; level < maxLevels; level += 1) {
    const { community, moved } = localMoving(current, resolution, maxSweeps, level === 0 ? options.initial : undefined)
    if (!moved) break
    membership = membership.map((c) => community[c] as number)
    current = aggregate(current, community)
  }
  return membership
}

/** Modularity of a partition, for tests and evaluation. */
export function modularity(graph: WeightedGraph, membership: Int32Array, resolution = 1): number {
  const degrees = degreesOf(graph)
  let total = 0
  for (const degree of degrees) total += degree
  if (total <= 0) return 0
  let inside = 0
  const tot = new Map<number, number>()
  graph.weights.forEach((row, i) => {
    const ci = membership[i] as number
    tot.set(ci, (tot.get(ci) ?? 0) + (degrees[i] as number))
    for (const [j, w] of row) if (membership[j] === ci) inside += w
  })
  let expected = 0
  for (const value of tot.values()) expected += value * value
  return inside / total - (resolution * expected) / (total * total)
}
