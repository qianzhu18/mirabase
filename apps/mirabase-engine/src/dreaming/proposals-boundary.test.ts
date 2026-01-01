import { readdirSync, readFileSync } from "node:fs"
import { join, relative } from "node:path"
import { fileURLToPath } from "node:url"

import { expect, test } from "vitest"

// Dream proposals hold statements and verbatim quotes. Writes, including erasure on forget and purge, go only through
// `dreaming/proposals.ts`: one missed erasure would leave user text behind.
const SOURCE_ROOT = fileURLToPath(new URL("..", import.meta.url))
const WRITE = /\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+memory_dream_proposals\b/iu

function sources(directory: string): readonly string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) return sources(path)
    return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") ? [path] : []
  })
}

test("only dreaming/proposals.ts writes memory_dream_proposals", () => {
  const writers = sources(SOURCE_ROOT).filter((path) => WRITE.test(readFileSync(path, "utf8")))
  expect(writers.map((path) => relative(SOURCE_ROOT, path))).toEqual(["dreaming/proposals.ts"])
})
