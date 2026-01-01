import { expect, test } from "vitest"

import { logTimestamp } from "./log-timestamps.js"

test("timestamps use local time, padded to milliseconds", () => {
  const stamp = logTimestamp(new Date(2026, 6, 29, 4, 5, 6, 7))

  expect(stamp).toBe("2026-07-29 04:05:06.007")
})

test("timestamps sort lexicographically, also within one second", () => {
  const earlier = logTimestamp(new Date(2026, 6, 29, 13, 17, 2, 40))
  const later = logTimestamp(new Date(2026, 6, 29, 13, 17, 2, 300))

  expect(earlier < later).toBe(true)
})
