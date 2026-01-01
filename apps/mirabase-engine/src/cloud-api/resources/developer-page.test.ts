import { expect, test } from "vitest"

import { EngineError } from "../../engine-error.js"
import { assertOnlyQuery, parseDeveloperPage } from "./developer-page.js"
import { parseTreeQuery } from "./developer-tree-routes.js"

function thrownBy(run: () => unknown): unknown {
  try {
    run()
  } catch (error) {
    return error
  }
  throw new Error("expected a throw")
}

test("an unknown query parameter names the ones the route accepts", () => {
  const error = thrownBy(() => { assertOnlyQuery({ path: ["/a"], depth: ["5"] }, ["path", "recursive"]) })
  expect(error).toBeInstanceOf(EngineError)
  expect(error).toMatchObject({
    code: "validation_error", status: 422, field: "depth",
    message: "unknown query parameter \"depth\"; this route accepts: path, recursive",
  })
})

test("a route without query parameters says so", () => {
  expect(thrownBy(() => { assertOnlyQuery({ depth: ["5"] }, []) })).toMatchObject({
    code: "validation_error", status: 422, field: "depth",
    message: "unknown query parameter \"depth\"; this route takes no query parameters",
  })
})

test("a plain list accepts limit and cursor, 20 a page by default and at most 100", () => {
  expect(thrownBy(() => parseDeveloperPage({ depth: ["5"] }))).toMatchObject({
    code: "validation_error", status: 422, field: "depth",
    message: "unknown query parameter \"depth\"; this route accepts: limit, cursor",
  })
  expect(parseDeveloperPage({})).toEqual({ limit: 20 })
  expect(parseDeveloperPage({ limit: ["100"] })).toEqual({ limit: 100 })
  expect(thrownBy(() => parseDeveloperPage({ limit: ["101"] }))).toMatchObject({
    code: "validation_error", status: 422, field: "limit", message: "limit must be an integer between 1 and 100",
  })
})

test("tree: depth is refused with the accepted parameters, recursive among them", () => {
  for (const key of ["depth", "max_depth"]) {
    expect(thrownBy(() => parseTreeQuery({ [key]: ["5"] })), key).toMatchObject({
      code: "validation_error", status: 422, field: key,
      message: `unknown query parameter "${key}"; this route accepts: path, recursive, limit, cursor, branch, snapshot, as_of`,
    })
  }
})

test("tree: 20 nodes a page by default, at most 100, the whole subtree with recursive=true", () => {
  expect(parseTreeQuery({})).toMatchObject({ recursive: false, limit: 20 })
  expect(parseTreeQuery({ path: ["/docs"], recursive: ["true"], limit: ["100"] })).toMatchObject({ recursive: true, limit: 100 })
  expect(thrownBy(() => parseTreeQuery({ limit: ["101"] }))).toMatchObject({
    code: "validation_error", status: 422, field: "limit", message: "limit must be an integer between 1 and 100",
  })
})
