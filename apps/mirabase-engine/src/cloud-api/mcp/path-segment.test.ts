import { expect, test } from "vitest"

import { isNormalizedPath, isSafePathSegment, pathSegment, UnsafePathSegmentError } from "./path-segment.js"

// `encodeURIComponent` keeps `.` and `..`, and the URL parser resolves dot segments (also `%2E%2E`), so an id
// of `..` moved an MCP tool's request to another route.

test("dot segments and the empty string are refused; anything else is encoded as one segment", () => {
  for (const value of ["", ".", ".."]) {
    expect(isSafePathSegment(value)).toBe(false)
    expect(() => pathSegment(value)).toThrow(UnsafePathSegmentError)
  }
  expect(pathSegment("...")).toBe("...")
  expect(pathSegment("a/b")).toBe("a%2Fb")
  expect(pathSegment("%2E%2E")).toBe("%252E%252E")
  expect(pathSegment("ext:acme")).toBe("ext%3Aacme")
})

test("a path the URL parser would rewrite is not normalized", () => {
  expect(isNormalizedPath("/v2/spaces/s1/branches/b1?x=1")).toBe(true)
  expect(isNormalizedPath(`/v2/spaces/s1/branches/${encodeURIComponent("..")}`)).toBe(false)
  expect(isNormalizedPath("/v2/spaces/s1/branches/%2E%2E")).toBe(false)
  expect(isNormalizedPath("/v2/spaces/./files")).toBe(false)
  expect(isNormalizedPath(`/v2/spaces/${pathSegment("%2E%2E")}/files`)).toBe(true)
})
