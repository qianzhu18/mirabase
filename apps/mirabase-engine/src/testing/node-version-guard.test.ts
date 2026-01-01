import { readFileSync } from "node:fs"

import { describe, expect, test } from "vitest"

import { nodeVersionProblem } from "./node-version-guard.js"

const RANGE = ">=24.0.0 <25.0.0"

describe("the engine tests refuse an unsupported Node major", () => {
  test("Node 24 is accepted", () => {
    expect(nodeVersionProblem("v24.0.0", RANGE)).toBeUndefined()
    expect(nodeVersionProblem("v24.22.2", RANGE)).toBeUndefined()
  })

  test("Node 26 and Node 22 are refused with the way out", () => {
    for (const version of ["v26.13.0", "v25.0.0", "v22.12.0"]) {
      const problem = nodeVersionProblem(version, RANGE)
      expect(problem).toContain(version)
      expect(problem).toContain("node@24")
    }
  })

  test("a range in another shape is reported, not guessed", () => {
    expect(nodeVersionProblem("v24.1.0", "^24")).toContain("does not understand")
  })

  test("the root engines range is in the shape the check reads", () => {
    const manifest = JSON.parse(readFileSync(new URL("../../../../package.json", import.meta.url), "utf8")) as {
      readonly engines: { readonly node: string }
    }
    expect(nodeVersionProblem("v24.14.1", manifest.engines.node)).toBeUndefined()
  })
})
