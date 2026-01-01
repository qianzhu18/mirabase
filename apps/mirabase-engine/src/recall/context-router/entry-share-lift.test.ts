import { describe, expect, test } from "vitest"

import { CONTEXT_ENTRY_SHARE_LIFT_ENV, contextEntryShareLiftEnabled } from "./entry-share-lift.js"

describe(CONTEXT_ENTRY_SHARE_LIFT_ENV, () => {
  test.each([undefined, "", " ", "off", "OFF"])("%j is off (the default)", (value) => {
    expect(contextEntryShareLiftEnabled({ [CONTEXT_ENTRY_SHARE_LIFT_ENV]: value })).toBe(false)
  })

  test.each(["on", " On "])("%j is on", (value) => {
    expect(contextEntryShareLiftEnabled({ [CONTEXT_ENTRY_SHARE_LIFT_ENV]: value })).toBe(true)
  })

  test.each(["yes", "true", "1"])("%j is refused", (value) => {
    expect(() => contextEntryShareLiftEnabled({ [CONTEXT_ENTRY_SHARE_LIFT_ENV]: value })).toThrow(CONTEXT_ENTRY_SHARE_LIFT_ENV)
  })
})
