/**
 * Unified diff, for people and agents only. Merge does not use it: merge replaces whole files by path and does no
 * three-way content merge.
 *
 * Greedy Myers algorithm after trimming the common prefix and suffix. It is bounded because the diff runs on the
 * request path and O(ND) is quadratic for two large files that differ on every line. Over budget it returns undefined;
 * the caller reports that no diff is given and still returns the path-level changes.
 */
export const MAX_DIFF_LINES = 20_000
const MAX_EDIT_DISTANCE = 2_000
const CONTEXT_LINES = 3

type Op = { readonly kind: "same" | "del" | "add"; readonly line: string }

function splitLines(text: string): string[] {
  if (text === "") return []
  const lines = text.split("\n")
  if (lines.at(-1) === "") lines.pop()
  return lines
}

/** Each step keeps a snapshot of V for backtracking, which takes O(D²) memory, so the edit distance is capped. */
function myers(a: readonly string[], b: readonly string[]): readonly Op[] | undefined {
  const n = a.length
  const m = b.length
  const max = Math.min(n + m, MAX_EDIT_DISTANCE)
  const offset = max + 1
  let v = new Int32Array(2 * max + 3)
  const trace: Int32Array[] = []
  for (let d = 0; d <= max; d += 1) {
    trace.push(v.slice())
    const next = v.slice()
    for (let k = -d; k <= d; k += 2) {
      const down = k === -d || (k !== d && (v[offset + k - 1] ?? 0) < (v[offset + k + 1] ?? 0))
      let x = down ? v[offset + k + 1] ?? 0 : (v[offset + k - 1] ?? 0) + 1
      let y = x - k
      while (x < n && y < m && a[x] === b[y]) {
        x += 1
        y += 1
      }
      next[offset + k] = x
      if (x >= n && y >= m) return backtrack(a, b, trace, { d, offset })
    }
    v = next
  }
  return undefined
}

function backtrack(
  a: readonly string[],
  b: readonly string[],
  trace: readonly Int32Array[],
  end: { readonly d: number; readonly offset: number },
): readonly Op[] {
  const { offset } = end
  const ops: Op[] = []
  let x = a.length
  let y = b.length
  for (let d = end.d; d > 0; d -= 1) {
    const v = trace[d] ?? new Int32Array(0)
    const k = x - y
    const down = k === -d || (k !== d && (v[offset + k - 1] ?? 0) < (v[offset + k + 1] ?? 0))
    const previousK = down ? k + 1 : k - 1
    const previousX = v[offset + previousK] ?? 0
    const previousY = previousX - previousK
    while (x > previousX && y > previousY) {
      x -= 1
      y -= 1
      ops.push({ kind: "same", line: a[x] ?? "" })
    }
    if (down) {
      y -= 1
      ops.push({ kind: "add", line: b[y] ?? "" })
    } else {
      x -= 1
      ops.push({ kind: "del", line: a[x] ?? "" })
    }
  }
  while (x > 0 && y > 0) {
    x -= 1
    y -= 1
    ops.push({ kind: "same", line: a[x] ?? "" })
  }
  return ops.reverse()
}

function hunkRange(start: number, count: number): string {
  if (count === 0) return `${String(start)},0`
  return count === 1 ? String(start + 1) : `${String(start + 1)},${String(count)}`
}

const MARK = { same: " ", del: "-", add: "+" } as const

function renderHunks(ops: readonly Op[], start: { readonly old: number; readonly new: number }): string[] {
  const changed = ops.flatMap((op, index) => (op.kind === "same" ? [] : [index]))
  const output: string[] = []
  let cursor = 0
  while (cursor < changed.length) {
    const first = changed[cursor] ?? 0
    let last = first
    cursor += 1
    while (cursor < changed.length && (changed[cursor] ?? 0) - last <= CONTEXT_LINES * 2) {
      last = changed[cursor] ?? last
      cursor += 1
    }
    const from = Math.max(0, first - CONTEXT_LINES)
    const to = Math.min(ops.length, last + CONTEXT_LINES + 1)
    let oldLine = start.old
    let newLine = start.new
    for (const op of ops.slice(0, from)) {
      if (op.kind !== "add") oldLine += 1
      if (op.kind !== "del") newLine += 1
    }
    const hunk = ops.slice(from, to)
    const oldCount = hunk.filter((op) => op.kind !== "add").length
    const newCount = hunk.filter((op) => op.kind !== "del").length
    output.push(`@@ -${hunkRange(oldLine, oldCount)} +${hunkRange(newLine, newCount)} @@`)
    for (const op of hunk) output.push(`${MARK[op.kind]}${op.line}`)
  }
  return output
}

/**
 * Unified diff of two texts; `label` holds the paths. Returns an empty string for identical content and undefined over
 * budget. A difference in the trailing newline is not marked, because the comparison is by line.
 */
export function unifiedDiff(before: string, after: string, label: { readonly before: string; readonly after: string }): string | undefined {
  const a = splitLines(before)
  const b = splitLines(after)
  if (a.length > MAX_DIFF_LINES || b.length > MAX_DIFF_LINES) return undefined
  let head = 0
  while (head < a.length && head < b.length && a[head] === b[head]) head += 1
  let tail = 0
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail += 1
  if (head === a.length && head === b.length) return ""
  const ops = myers(a.slice(head, a.length - tail), b.slice(head, b.length - tail))
  if (ops === undefined) return undefined
  const context: Op[] = [
    ...a.slice(Math.max(0, head - CONTEXT_LINES), head).map((line): Op => ({ kind: "same", line })),
    ...ops,
    ...a.slice(a.length - tail, a.length - tail + CONTEXT_LINES).map((line): Op => ({ kind: "same", line })),
  ]
  const skipped = Math.max(0, head - CONTEXT_LINES)
  return [`--- ${label.before}`, `+++ ${label.after}`, ...renderHunks(context, { old: skipped, new: skipped })].join("\n") + "\n"
}
