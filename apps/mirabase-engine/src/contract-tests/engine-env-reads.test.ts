import { readdirSync, readFileSync } from "node:fs"
import { join, relative } from "node:path"

import { expect, test } from "vitest"

import {
  answerLeaseWaitMs, DEFAULT_ANSWER_LEASE_WAIT_MS, DEFAULT_DEVELOPER_ANSWER_LEASE_WAIT_MS, developerAnswerLeaseWaitMs,
} from "../cloud-api/resources/answer-lease-wait.js"
import { engineConfigEnv } from "../engine.js"

/**
 * `engine.env` carries only allowlisted variables (`CONFIG_KEYS` in `engine.ts`, never credentials). A variable read
 * through `engine.env` that is not in the allowlist always reads as unset, so its documented option silently does
 * nothing.
 *
 * This test scans the source: every name read as `engine.env["X"]`, or read by name in the body of a function that is
 * called with `engine.env`, must be in the allowlist or in the table below with a reason. Only literal names are
 * recognized; reads through constant tables are not seen. Only one level is followed: names read by a function that
 * receives `engine.env` from another function are not seen. Add the name to the allowlist directly when introducing
 * such a read.
 */

const SRC = join(import.meta.dirname, "..")

/** Names read through `engine.env` that are deliberately not in the allowlist. */
const NOT_WHITELISTED: Readonly<Record<string, string>> = {
  // `entry-distill-windows.ts` uses `engine.env` to compute the fingerprint of the distillation stage cache
  // (`processing/stage-cache.ts`), so these names are never readable and the fingerprint holds `not_configured`. Do not
  // change: making them readable would invalidate every stored distillation cache and force a full re-distillation.
  LLM_BASE_URL: "stage-cache fingerprint of entry distillation: changing it would invalidate every stored distillation cache",
  LLM_FALLBACK_BASE_URL: "same as LLM_BASE_URL",
  LLM_FALLBACK_MODEL: "same as LLM_BASE_URL",
  LLM_FALLBACK_TEMPERATURE: "same as LLM_BASE_URL",
  LLM_MODEL: "same as LLM_BASE_URL",
  LLM_PROVIDER: "same as LLM_BASE_URL",
  LLM_TEMPERATURE: "same as LLM_BASE_URL",
}

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name !== "testing") walk(path, out)
    } else if (entry.name.endsWith(".ts") && !/\.(?:test|spec)\.ts$/u.test(entry.name) && !entry.name.endsWith(".d.ts")) {
      out.push(path)
    }
  }
  return out
}

const files = walk(SRC).map((path) => ({
  path: relative(SRC, path),
  source: readFileSync(path, "utf8").replace(/\/\*[\s\S]*?\*\//gu, " ").replace(/(^|[^:"'`\\])\/\/.*$/gmu, "$1"),
}))

const ENGINE_ENV = String.raw`(?:engine|scoped|scopedEngine|this\.engine|context\.engine|options\.engine|deps\.engine|input\.engine|request\.engine)\.env`
const CALL = new RegExp(String.raw`([A-Za-z_][A-Za-z0-9_]*)\((?:[^()]*?,\s*)?${ENGINE_ENV}\b`, "gu")
const DIRECT = new RegExp(String.raw`${ENGINE_ENV}(?:\[\s*"([A-Z][A-Z0-9_]+)"\s*\]|\.([A-Z][A-Z0-9_]+)\b)`, "gu")
const NAME = /"((?:MIRABASE|LLM|DASHSCOPE|JINA|TINYFISH)_[A-Z0-9_]+)"/gu

/** Returns the bodies that start at `function name(` or `const name =` and end at the next `}` in column 0. */
function bodiesOf(name: string): { readonly path: string; readonly body: string }[] {
  const definition = new RegExp(String.raw`(?:^|\n)(?:export\s+)?(?:async\s+)?(?:function\s+${name}\s*[<(]|const\s+${name}\s*[:=])`, "u")
  return files.flatMap(({ path, source }) => {
    const match = definition.exec(source)
    if (match === null) return []
    const end = source.indexOf("\n}", match.index)
    return [{ path, body: source.slice(match.index, end < 0 ? source.length : end) }]
  })
}

function namesReadThroughEngineEnv(): Map<string, string> {
  const read = new Map<string, string>()
  const helpers = new Set<string>()
  for (const { path, source } of files) {
    for (const match of source.matchAll(CALL)) if (match[1] !== undefined) helpers.add(match[1])
    for (const match of source.matchAll(DIRECT)) read.set((match[1] ?? match[2]) as string, `engine.env in ${path}`)
  }
  for (const helper of helpers) {
    for (const { path, body } of bodiesOf(helper)) {
      for (const match of body.matchAll(NAME)) read.set(match[1] as string, `${helper}(engine.env) in ${path}`)
    }
  }
  return read
}

test("every variable read through engine.env is on its whitelist", () => {
  const read = namesReadThroughEngineEnv()
  // The scan is not empty: it sees the helpers this test was written for.
  // Two helpers read it since: the one used with the developer API off and the developer API's (which has its own default).
  expect(read.get("MIRABASE_ANSWER_LEASE_WAIT_MS")).toMatch(/answerLeaseWaitMs/iu)
  expect(read.get("MIRABASE_AUTO_CLASSIFY")).toMatch(/autoClassifyEnabled/u)
  const dropped = [...read]
    .filter(([name]) => engineConfigEnv({ [name]: "x" })[name] === undefined && NOT_WHITELISTED[name] === undefined)
    .map(([name, where]) => `${name} (${where})`)
  expect(dropped, "add these to CONFIG_KEYS in engine.ts, or to NOT_WHITELISTED here with the reason").toEqual([])
  const stale = Object.keys(NOT_WHITELISTED).filter((name) => !read.has(name) || engineConfigEnv({ [name]: "x" })[name] !== undefined)
  expect(stale, "NOT_WHITELISTED entries that are no longer read through engine.env, or are whitelisted now").toEqual([])
})

test("MIRABASE_ANSWER_LEASE_WAIT_MS reaches the answer routes", () => {
  const env = engineConfigEnv({ MIRABASE_ANSWER_LEASE_WAIT_MS: "0" })
  expect(answerLeaseWaitMs(env)).toBe(0)
  expect(answerLeaseWaitMs(engineConfigEnv({}))).toBe(DEFAULT_ANSWER_LEASE_WAIT_MS)
  expect(developerAnswerLeaseWaitMs(env)).toBe(0)
  expect(developerAnswerLeaseWaitMs(engineConfigEnv({}))).toBe(DEFAULT_DEVELOPER_ANSWER_LEASE_WAIT_MS)
})
