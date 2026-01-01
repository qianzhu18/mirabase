/**
 * vitest setupFiles for the no-database unit tier (`vitest.unit.config.ts`).
 *
 * The unit tier runs the pure-logic test files with no services at all. Opening a
 * database here is always a mistake: either the file was wrongly classified as pure
 * (fix the rule in `unit-tier.ts`), or a pure module grew a database dependency.
 * So the driver seam is pointed at a function that fails with that explanation,
 * instead of silently trying whatever happens to listen on the default port.
 */

import "./install-test-edition.js"

import { useDbDriver } from "../db/db.js"
import { assertSupportedNode } from "./node-version-guard.js"

assertSupportedNode()

useDbDriver(() =>
  Promise.reject(
    new Error(
      "The unit tier has no database. This test opened one: run it in the integration tier "
        + "(`pnpm --filter @mirabase/engine test`), and make sure `src/testing/unit-tier.ts` "
        + "classifies it as an integration test.",
    ),
  ),
)
