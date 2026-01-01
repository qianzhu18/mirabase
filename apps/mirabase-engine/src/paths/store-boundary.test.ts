import { readdirSync, readFileSync } from "node:fs"
import { join, relative } from "node:path"
import { fileURLToPath } from "node:url"

import { expect, test } from "vitest"

const SOURCE_ROOT = fileURLToPath(new URL("..", import.meta.url))
const WRITE = /\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+path_(?:nodes|tombstones)\b/iu

function sources(directory: string): readonly string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) return sources(path)
    return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") ? [path] : []
  })
}

test("only paths/store.ts writes path_nodes and path_tombstones", () => {
  const writers = sources(SOURCE_ROOT).filter((path) => WRITE.test(readFileSync(path, "utf8")))
  expect(writers.map((path) => relative(SOURCE_ROOT, path))).toEqual(["paths/store.ts"])
})
