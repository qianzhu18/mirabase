/**
 * Refuses to run the engine tests on a Node major outside the repository's `engines` range.
 *
 * Why this exists: this machine's default `node` became Node 26 while the repository pins Node 24
 * (`package.json` `engines`, `toolchain.lock.json`, the production image). Under Node 26 the test-only bootstrap of the
 * extraction worker (`adapters/extraction.ts`, `SOURCE_BOOTSTRAP`) cannot start: Node 26 dropped
 * `stripTypeScriptTypes(…, { mode: "transform" })`, which the TypeScript sources need (parameter properties). Every
 * parse job then fails with a retryable `extraction worker failed to start`, `processUntilIdle` returns with the job
 * waiting for its retry, and hundreds of tests fail far from the cause ("no fact: …", empty search results). Production
 * runs the built `.js` worker on Node 24 and is not affected.
 *
 * A wrong runtime is a configuration error, so the test run stops at once and says which Node to use, instead of
 * producing hundreds of misleading failures.
 */

import { readFileSync } from "node:fs"

const ROOT_PACKAGE_JSON = new URL("../../../../package.json", import.meta.url)

/**
 * The problem with running on `version` (e.g. `v26.13.0`) under `range` (the root `engines.node`, which this
 * repository writes as `>=A.B.C <D.0.0`), or undefined when it is supported. Only the major is compared: the range
 * covers exactly the majors from A up to but not including D.
 */
export function nodeVersionProblem(version: string, range: string): string | undefined {
  const bounds = /^>=(\d+)\.\d+\.\d+ <(\d+)\.0\.0$/u.exec(range.trim())
  if (bounds === null) return `engines.node is "${range}", which this check does not understand; expected ">=A.B.C <D.0.0"`
  const running = /^v?(\d+)\./u.exec(version)
  if (running === null) return `cannot read the Node version "${version}"`
  const major = Number(running[1])
  const lowest = Number(bounds[1])
  const below = Number(bounds[2])
  if (major >= lowest && major < below) return undefined
  return `the engine tests need Node ${range} (root package.json engines; toolchain.lock.json pins the exact version), `
    + `but this run uses Node ${version}. Put a supported Node first on PATH (with Homebrew: `
    + "export PATH=/opt/homebrew/opt/node@24/bin:$PATH) and run again. Under another major the tests fail far from the "
    + "cause: on Node 26 the extraction worker cannot load the TypeScript sources, every parse job fails, and tests "
    + "report missing facts or empty results."
}

export function assertSupportedNode(): void {
  const manifest = JSON.parse(readFileSync(ROOT_PACKAGE_JSON, "utf8")) as { readonly engines?: { readonly node?: string } }
  const range = manifest.engines?.node
  if (range === undefined) throw new Error("the root package.json has no engines.node; the Node version check cannot run")
  const problem = nodeVersionProblem(process.version, range)
  if (problem !== undefined) throw new Error(problem)
}
