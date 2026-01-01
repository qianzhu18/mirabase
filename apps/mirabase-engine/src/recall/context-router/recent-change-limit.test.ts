import { expect, test } from "vitest"

import { DEFAULT_RECENT_CHANGE_NOMINATIONS, recentChangeLimit } from "./sources.js"

test("recent changes: capped outside an audit, full count in an audit, configurable", () => {
  expect(recentChangeLimit({}, "task", 60)).toBe(DEFAULT_RECENT_CHANGE_NOMINATIONS)
  expect(recentChangeLimit({}, "task", 5)).toBe(5)
  expect(recentChangeLimit({}, "audit", 60)).toBe(60)
  expect(recentChangeLimit({ MIRABASE_CONTEXT_RECENT_CHANGES: "all" }, "task", 60)).toBe(60)
  expect(recentChangeLimit({ MIRABASE_CONTEXT_RECENT_CHANGES: "30" }, "research", 60)).toBe(30)
  expect(recentChangeLimit({ MIRABASE_CONTEXT_RECENT_CHANGES: "nonsense" }, "task", 60)).toBe(DEFAULT_RECENT_CHANGE_NOMINATIONS)
})
