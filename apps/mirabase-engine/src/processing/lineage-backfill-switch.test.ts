import { expect, test } from "vitest"

import { resolveLegacyLineageBackfill } from "./lineage-backfill.js"

test("the startup lineage backfill defaults to on and accepts only on / off", () => {
  expect(resolveLegacyLineageBackfill({})).toBe(true)
  expect(resolveLegacyLineageBackfill({ MIRABASE_LEGACY_LINEAGE_BACKFILL: "on" })).toBe(true)
  expect(resolveLegacyLineageBackfill({ MIRABASE_LEGACY_LINEAGE_BACKFILL: "off" })).toBe(false)
  expect(() => resolveLegacyLineageBackfill({ MIRABASE_LEGACY_LINEAGE_BACKFILL: "false" })).toThrow(/MIRABASE_LEGACY_LINEAGE_BACKFILL/u)
})
