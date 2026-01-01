/**
 * Path segments of the `/v2` requests MCP tools build.
 *
 * `encodeURIComponent` leaves `.` and `..` as they are, and the URL parser resolves dot segments (also `%2E%2E`), so a
 * branch named `..` turned `DELETE /v2/spaces/S/branches/..` into `DELETE /v2/spaces/S/`. Not exploitable with the
 * current routes (Hono's strict routing gives 404), but a tool that says "abandon a branch" must not be able to reach
 * another write route. Ids, Space references and branch names are therefore checked before a path is built (the tool
 * input schemas refuse them as invalid params), and the bridge refuses a path the URL parser would change
 * (`isNormalizedPath`).
 */

const DOT_SEGMENTS: ReadonlySet<string> = new Set(["", ".", ".."])

/** Whether a value can stand as one path segment once encoded: not empty, not a dot segment. */
export function isSafePathSegment(value: string): boolean {
  return !DOT_SEGMENTS.has(value)
}

export const UNSAFE_SEGMENT_MESSAGE = "must not be empty, \".\" or \"..\""

export class UnsafePathSegmentError extends Error {
  constructor() {
    super(`a path segment ${UNSAFE_SEGMENT_MESSAGE}`)
    this.name = "UnsafePathSegmentError"
  }
}

/** One encoded path segment; throws for a value that would not stay one segment. */
export function pathSegment(value: string): string {
  if (!isSafePathSegment(value)) throw new UnsafePathSegmentError()
  return encodeURIComponent(value)
}

/** Whether the URL parser keeps this path (and so the route it names) as written. */
export function isNormalizedPath(path: string): boolean {
  const end = path.search(/[?#]/u)
  const pathname = end < 0 ? path : path.slice(0, end)
  try {
    return new URL(pathname, "http://mcp.invalid").pathname === pathname
  } catch {
    return false
  }
}
