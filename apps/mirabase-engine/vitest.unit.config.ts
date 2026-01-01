import { defineConfig } from "vitest/config"

import { classifyEngineTests } from "./src/testing/unit-tier.js"

// The no-database tier: `pnpm test:unit` (repo root) or `pnpm --filter @mirabase/engine test:unit`.
//
// Runs the test files that never open a database, with no Docker, no PostgreSQL and no
// vector index. Which files those are is decided mechanically by `src/testing/unit-tier.ts`
// (read the rule there); nothing is listed by hand and no file is moved.
//
// This config has **no globalSetup**. The default config's global setup rebuilds the test
// database and fails when PostgreSQL is not reachable, which is what used to keep even
// pure-function tests behind Docker. Instead, `vitest-unit-setup.ts` installs a database
// driver that throws, and the connection URLs below point at a closed port, so a test that
// does reach for a service fails here with an explanation rather than connecting to
// whatever happens to be running on the default ports.
//
// The full suite (`vitest.config.ts`) still runs every one of these files on real
// PostgreSQL; this tier is the fast subset, not a replacement.
const NOWHERE = "127.0.0.1:1"

export default defineConfig({
  test: {
    include: [...classifyEngineTests(import.meta.dirname).unit],
    testTimeout: 30_000,
    hookTimeout: 30_000,
    setupFiles: ["./src/testing/vitest-unit-setup.ts"],
    env: {
      MIRABASE_TEST_PG_URL: `postgres://unit:unit@${NOWHERE}/unit_tier_has_no_database`,
      MIRABASE_TEST_QDRANT_URL: `http://${NOWHERE}`,
    },
  },
})
