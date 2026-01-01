import { readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "vitest"

import { CONCURRENCY_LIMIT_MESSAGE_PREFIX, rateLimitKind } from "./developer-remediation.js"

test("the kind of a 429 is derived from the message prefix", () => {
  expect(rateLimitKind("too many concurrent retrieval requests")).toBe("concurrency")
  expect(rateLimitKind("too many concurrent writes to this Space")).toBe("concurrency")
  expect(rateLimitKind("request rate limit exceeded")).toBe("request_rate")
  expect(rateLimitKind("too many task records: a key writes at most 200 per hour")).toBe("task_records")
  expect(rateLimitKind(undefined)).toBe("request_rate")
})

function sources(dir: string): readonly string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return sources(path)
    return name.endsWith(".ts") && !name.endsWith(".test.ts") ? [path] : []
  })
}

// `limit` is derived from the message prefix. A new `rate_limited` error whose message neither starts with the
// concurrency prefix nor appears in the request-rate set below fails this test: use the prefix or register the message
// as request rate.
const REQUEST_RATE_MESSAGES = new Set(["request rate limit exceeded"])

test("every rate_limited error in cloud-api has a recognizable kind", () => {
  const sites = sources(new URL(".", import.meta.url).pathname).flatMap((path) => {
    const text = readFileSync(path, "utf8")
    return [...text.matchAll(/(?:EngineError|errorBody)\(\s*"rate_limited",\s*429,\s*("([^"]*)"|[A-Za-z_]\w*)/gu)]
      .map((match) => ({ path, literal: match[2], variable: match[2] === undefined ? match[1] : undefined }))
  })
  expect(sites.length).toBeGreaterThanOrEqual(4)
  for (const site of sites) {
    // Messages passed through a variable (`message` of `acquireLease`) are covered by the literals at the call sites,
    // which are in the same file.
    if (site.literal === undefined) {
      const text = readFileSync(site.path, "utf8")
      const messages = [...text.matchAll(/message:\s*"([^"]*)"/gu)].map((match) => match[1] ?? "")
      expect(messages.length, site.path).toBeGreaterThan(0)
      for (const message of messages) expect(message.startsWith(CONCURRENCY_LIMIT_MESSAGE_PREFIX), `${site.path}: ${message}`).toBe(true)
      continue
    }
    expect(site.literal.startsWith(CONCURRENCY_LIMIT_MESSAGE_PREFIX) || REQUEST_RATE_MESSAGES.has(site.literal), `${site.path}: ${site.literal}`).toBe(true)
  }
})
