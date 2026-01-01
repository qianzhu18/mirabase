import { expect, test } from "vitest"

import { resolveRecallPolicy } from "../src/index.js"

// Default-path gate: evaluation retrieval tuning must not change the effective policy of the public profiles.
test.each(["knowledge", "memory", "experience"] as const)("the default %s policy snapshot is unchanged", (profile) => {
  expect(resolveRecallPolicy({ profile }, {})).toMatchSnapshot()
})
