import { readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, test } from "vitest"

// Catalog queries span every schema unless constrained. Test suites run in parallel with one schema each, so an
// unconstrained query sees the tables of other suites: `detectLegacy` would adopt them and verify would pass on their
// columns. Such errors never fail a test, so a source scan enforces the constraint.
//
// Accepted forms:
// - `current_schema()`: explicit, preferred.
// - `::regclass`: resolves through search_path.
// - `JOIN pg_namespace ... WHERE namespace.nspname = $n`: the schema name is read from the same connection and passed
//   as a parameter.
const CATALOG_NAMES = [
  "pg_class",
  "pg_indexes",
  "pg_tables",
  "pg_views",
  "pg_matviews",
  "pg_sequences",
  "pg_trigger",
  "information_schema.",
] as const
const NAMESPACE_MARKERS = ["current_schema()", "::regclass"] as const

const ENGINE_SRC_DIR = new URL("..", import.meta.url).pathname

/** This file is full of catalog names as counter-examples, so the scan skips it. */
const SELF = "catalog-namespace-guard.test.ts"

/** Returns every backtick or double-quoted string literal in the source; SQL is written in those two forms. */
function stringLiterals(source: string): readonly string[] {
  const matches = source.match(/`[^`]*`|"(?:[^"\\\n]|\\.)*"/g)
  return matches ?? []
}

/** Collects every .ts file under src. Test files are included: their catalog queries can pass falsely too. */
function scannedSources(dir: string = ENGINE_SRC_DIR): readonly { readonly file: string; readonly source: string }[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return scannedSources(path)
    if (!entry.name.endsWith(".ts") || entry.name === SELF) return []
    return [{ file: path.slice(ENGINE_SRC_DIR.length), source: readFileSync(path, "utf8") }]
  })
}

describe("catalog query namespace constraint", () => {
  test("every catalog query is constrained to its own schema", () => {
    const offenders: string[] = []

    for (const { file, source } of scannedSources()) {
      for (const literal of stringLiterals(source)) {
        const touchesCatalog = CATALOG_NAMES.some((name) => literal.includes(name))
        if (!touchesCatalog) continue
        const parameterizedNamespace = /(?:JOIN|FROM)\s+pg_namespace\s+AS\s+namespace\b/iu.test(literal)
          && /namespace\.nspname\s*=\s*\$\d+/iu.test(literal)
        const scoped = NAMESPACE_MARKERS.some((marker) => literal.includes(marker))
          || parameterizedNamespace
        if (!scoped) offenders.push(`${file}: ${literal.replaceAll(/\s+/g, " ").slice(0, 90)}`)
      }
    }

    expect(offenders).toEqual([])
  })

  test("the scan actually finds catalog queries", () => {
    const hits = scannedSources().flatMap(({ source }) =>
      stringLiterals(source).filter((literal) => CATALOG_NAMES.some((name) => literal.includes(name))),
    )

    // If the regex stops matching string literals, the previous test passes silently; this catches it. The open-source
    // tree has fewer catalog queries than this one (no numbered migrations, 29 hits on 2026-12-06), so the floor is set
    // for both: it only has to tell "finds nothing" from "works".
    expect(hits.length).toBeGreaterThan(20)
  })
})
