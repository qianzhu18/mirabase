import { defineConfig } from "vitest/config"

// Tests run against a real PostgreSQL. Start it with:
//   docker compose -f docker-compose.test.yml -p mirabase-test up -d
// An unreachable database fails immediately and prints this command; there is no fallback to an embedded database.
//
// globalSetup does what must precede every suite: it recreates the test database and installs the extensions into the
// fixed `extensions` schema. setupFiles replaces `openDb` with the real implementation in each worker.
export default defineConfig({
  test: {
    // The protected runner shares an 8 GiB Docker VM with local services. Each
    // worker creates a real PostgreSQL schema; cap CI concurrency, not coverage.
    maxWorkers: process.env["CI"] ? 4 : undefined,
    // Only `src/` and `evals/` are scanned. An explicit include keeps test files elsewhere, such as standalone projects
    // under `scripts/`, out of the engine suite.
    include: [
      "src/**/*.{test,spec}.?(c|m)[jt]s?(x)",
      "evals/**/*.{test,spec}.?(c|m)[jt]s?(x)",
    ],
    // 90 s: heavy integration cases against the real database, vector index and object store are starved under full
    // parallel load at 30 s. 90 s still catches a real hang.
    testTimeout: 90_000,
    hookTimeout: 90_000,
    globalSetup: ["./src/testing/vitest-pg-global.ts"],
    setupFiles: ["./src/testing/vitest-pg-setup.ts"],
  },
})
