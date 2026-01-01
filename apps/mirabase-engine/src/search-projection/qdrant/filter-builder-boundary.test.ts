import { readFileSync, readdirSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { expect, test } from "vitest"

/**
 * Structural guard: within `qdrant/`, the top-level filter keys `must:`, `must_not:` and `should:` may appear only in
 * `filter.ts`, the single filter builder (`buildQdrantFilter`, `tenantScopeFilter`, `entryScopeFilter`).
 *
 * The source is scanned because types cannot enforce this: `QdrantFilter` fields are `readonly unknown[]`, so a
 * hand-written `{must: [...]}` literal satisfies the type. `buildQdrantFilter` always adds the `tenant` and `model_id`
 * conditions; a call site that builds its own filter can omit the tenant, and Qdrant then returns other tenants' points
 * without an error. A lone `must_not` is as dangerous, because it matches every tenant except the excluded points.
 *
 * The guard covers both the chunk and the centroid collection.
 */

const QDRANT_DIR = dirname(fileURLToPath(import.meta.url))

// The only files allowed to contain these keys: the filter builder, and the tests that compare against the builder's
// output.
const ALLOWED_FILES = new Set([
  "filter.ts",
  "filter.test.ts",
  "filter-builder-boundary.test.ts",
  "centroid-candidate-index.test.ts",
  "entry-residue.test.ts",
])

const RAW_FILTER_KEY = /\b(must|must_not|should)\s*:/

function qdrantModuleFiles(): readonly string[] {
  return readdirSync(QDRANT_DIR).filter((entry) => entry.endsWith(".ts") && !ALLOWED_FILES.has(entry))
}

/**
 * Strips block and line comments before scanning, because doc comments quote filter bodies such as
 * `must_not: [{has_id: [...]}]`. `//` inside string literals is not handled; that only makes the scan stricter.
 */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "")
}

test("filter key literals appear only in filter.ts within qdrant/", () => {
  const offenders = qdrantModuleFiles()
    .map((entry) => ({ entry, source: stripComments(readFileSync(join(QDRANT_DIR, entry), "utf8")) }))
    .filter(({ source }) => RAW_FILTER_KEY.test(source))
    .map(({ entry }) => entry)

  expect(offenders).toEqual([])
})

test("the guard flags a hand-written filter literal", () => {
  const bypass = 'export function leak() { return { must: [{ key: "x", match: { value: 1 } }] } }\n'
  expect(RAW_FILTER_KEY.test(bypass)).toBe(true)
  expect(ALLOWED_FILES.has("centroid-candidate-index.ts")).toBe(false)
})
