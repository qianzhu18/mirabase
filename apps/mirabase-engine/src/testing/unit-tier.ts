import { readFileSync, readdirSync } from "node:fs"
import { dirname, join, relative, resolve, sep } from "node:path"

/**
 * Which engine test files belong to the no-database unit tier.
 *
 * The engine's test suite runs on a real PostgreSQL on purpose (see `vitest.config.ts`).
 * About a third of the files never open a database, though: parsers, policies, contract
 * checks, prompt builders. This module picks those out so `pnpm test:unit` can run them
 * with no services at all.
 *
 * The rule is mechanical, and deliberately about the **test side** only. Following the
 * production import graph is useless here: almost every module reaches `engine.ts`
 * within a few hops, so a transitive rule calls two fifths of the pure files impure. What
 * decides whether a test needs a database is whether the test, or a test helper it uses,
 * builds an engine or opens a connection. So:
 *
 *   A test file is an **integration** test when the file itself, or any test-side module
 *   it imports (transitively: `src/testing/**`, `*test-support*`, `*fixture*`,
 *   `*harness*`, anything under `evals/`, other test files), contains one of
 *   `DATABASE_MARKERS`. Everything else is a **unit** test.
 *
 * The rule is checked, not trusted: the unit tier replaces the database driver with one
 * that throws (`vitest-unit-setup.ts`), so a file wrongly classified as pure fails loudly
 * there instead of quietly using whatever listens on the default port. When that
 * happens, extend `DATABASE_MARKERS` if a new way of opening a database appeared, or add
 * the file to `INTEGRATION_EXCEPTIONS` with the reason.
 *
 * Files are never moved between directories; the tier is a view over the same tree, and
 * the full suite (`pnpm --filter @mirabase/engine test`) still runs every file.
 */

/** Text that means "this opens a database or another real service". */
export const DATABASE_MARKERS: readonly RegExp[] = [
  /\bopenDb\s*\(/,
  /\bcreateEngine\s*\(/,
  /from\s+["']pg["']/,
  /testing\/(?:pg-|qdrant-test-config|s3-test-config)/,
]

/**
 * Integration tests the marker rule cannot see, because the database is opened by
 * production code the test calls rather than by anything on the test side.
 */
export const INTEGRATION_EXCEPTIONS: Readonly<Record<string, string>> = {
}

const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/
const TEST_SIDE = /\.(?:test|spec)\.[cm]?[jt]sx?$|\/testing\/|test-support|fixture|harness|\/evals\//
const RELATIVE_IMPORT =
  /(?:^|\n)\s*(?:import|export)\s+(?!type\b)(?:[^"'`;]*?\sfrom\s+)?["'](\.[^"']+)["']|import\(\s*["'](\.[^"']+)["']\s*\)/g

type Loaded = { readonly source: string; readonly imports: readonly string[] }

function posix(path: string): string {
  return sep === "/" ? path : path.split(sep).join("/")
}

function createLoader(): (file: string) => Loaded {
  const cache = new Map<string, Loaded>()
  return (file) => {
    const cached = cache.get(file)
    if (cached !== undefined) return cached
    let source = ""
    try {
      source = readFileSync(file, "utf8")
    } catch {
      // A generated or missing module has nothing to say about databases.
    }
    const imports: string[] = []
    for (const match of source.matchAll(RELATIVE_IMPORT)) {
      const specifier = match[1] ?? match[2]
      if (specifier !== undefined) imports.push(resolve(dirname(file), specifier).replace(/\.js$/, ".ts"))
    }
    const loaded = { source, imports }
    cache.set(file, loaded)
    return loaded
  }
}

function needsDatabase(file: string, load: (file: string) => Loaded): boolean {
  const seen = new Set([file])
  let frontier = [file]
  while (frontier.length > 0) {
    const next: string[] = []
    for (const current of frontier) {
      const { source, imports } = load(current)
      if (DATABASE_MARKERS.some((marker) => marker.test(source))) return true
      for (const imported of imports) {
        if (seen.has(imported) || !TEST_SIDE.test(posix(imported))) continue
        seen.add(imported)
        next.push(imported)
      }
    }
    frontier = next
  }
  return false
}

function testFiles(root: string, directory: string, found: string[]): string[] {
  let entries
  try {
    entries = readdirSync(join(root, directory), { withFileTypes: true })
  } catch {
    return found
  }
  for (const entry of entries) {
    if (entry.name === "node_modules" || entry.name === "dist") continue
    const path = `${directory}/${entry.name}`
    if (entry.isDirectory()) testFiles(root, path, found)
    else if (TEST_FILE.test(entry.name)) found.push(path)
  }
  return found
}

export type UnitTier = {
  /** Paths relative to the engine package root, sorted. */
  readonly unit: readonly string[]
  readonly integration: readonly string[]
}

/** Classify every test file the default config would run (`src/**` and `evals/**`). */
export function classifyEngineTests(engineRoot: string): UnitTier {
  const load = createLoader()
  const unit: string[] = []
  const integration: string[] = []
  for (const file of [...testFiles(engineRoot, "src", []), ...testFiles(engineRoot, "evals", [])].sort()) {
    const path = posix(relative(engineRoot, join(engineRoot, file)))
    if (Object.hasOwn(INTEGRATION_EXCEPTIONS, path) || needsDatabase(join(engineRoot, file), load)) integration.push(path)
    else unit.push(path)
  }
  return { unit, integration }
}
