/**
 * Vector helpers of topic clustering. Vectors are unit-normalized `Float32Array`s, so cosine similarity is a dot
 * product. Pure functions, no dependency.
 */

export function normalize(values: ArrayLike<number>): Float32Array | undefined {
  const vector = Float32Array.from(values as ArrayLike<number>)
  let norm = 0
  for (let index = 0; index < vector.length; index += 1) norm += (vector[index] ?? 0) * (vector[index] ?? 0)
  if (!(norm > 0) || !Number.isFinite(norm)) return undefined
  const scale = 1 / Math.sqrt(norm)
  for (let index = 0; index < vector.length; index += 1) vector[index] = (vector[index] ?? 0) * scale
  return vector
}

export function dot(a: Float32Array, b: Float32Array): number {
  let sum = 0
  const length = Math.min(a.length, b.length)
  for (let index = 0; index < length; index += 1) sum += (a[index] as number) * (b[index] as number)
  return sum
}

/** Normalized mean of unit vectors; undefined for an empty set or a zero mean. */
export function centroidOf(vectors: readonly Float32Array[]): Float32Array | undefined {
  const first = vectors[0]
  if (first === undefined) return undefined
  const sum = new Float32Array(first.length)
  for (const vector of vectors) {
    for (let index = 0; index < sum.length; index += 1) sum[index] = (sum[index] as number) + (vector[index] ?? 0)
  }
  return normalize(sum)
}

/**
 * Background similarity of a set: the median cosine of a deterministic sample of pairs. Embedding models differ in how
 * similar unrelated texts look (anisotropy), so edge weights and the attach threshold are measured above this level
 * instead of against an absolute number.
 */
export function backgroundSimilarity(vectors: readonly Float32Array[], samples = 2_000): number {
  const n = vectors.length
  if (n < 2) return 0
  const values: number[] = []
  const pairs = Math.min(samples, (n * (n - 1)) / 2)
  for (let step = 0; values.length < pairs && step < pairs * 4; step += 1) {
    const i = (step * 7_919 + 13) % n
    const j = (step * 104_729 + 7 + i) % n
    if (i === j) continue
    values.push(dot(vectors[i] as Float32Array, vectors[j] as Float32Array))
  }
  if (values.length === 0) return 0
  values.sort((a, b) => a - b)
  return values[Math.floor(values.length / 2)] as number
}

/** Similarity rescaled so the background maps to 0 and identity to 1. */
export function adjusted(similarity: number, background: number): number {
  const span = 1 - background
  return span <= 1e-6 ? 0 : (similarity - background) / span
}
