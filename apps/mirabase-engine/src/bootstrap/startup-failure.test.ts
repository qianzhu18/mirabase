import { afterEach, expect, test } from "vitest"

import { reportStartupFailure } from "./startup-failure.js"

afterEach(() => { process.exitCode = undefined })

test("the cause comes first on one line, then only the stack frames; the exit code is 1", () => {
  const out: string[] = []
  const error = new Error("MIRABASE_EMBED_DIM=5 is invalid; use an integer from 8 to 4096")
  reportStartupFailure(error, (text) => out.push(text))
  const lines = out.join("").split("\n").filter(Boolean)
  expect(lines[0]).toMatch(/^mirabase engine did not start: .*MIRABASE_EMBED_DIM=5 is invalid; use an integer from 8 to 4096$/u)
  expect(lines.slice(1).every((line) => line.trimStart().startsWith("at "))).toBe(true)
  expect(process.exitCode).toBe(1)
})

test("the hint after the colon stays; credentials in a URL and key-shaped strings do not", () => {
  const out: string[] = []
  reportStartupFailure(new Error("MIRABASE_DATABASE_URL is not set: the runtime connection to PostgreSQL"), (text) => out.push(text))
  expect(out[0]).toBe("mirabase engine did not start: MIRABASE_DATABASE_URL is not set: the runtime connection to PostgreSQL\n")
  out.length = 0
  reportStartupFailure(new Error("cannot connect to postgres://mirabase_runtime:s3cret-pass@db:5432/mirabase with mb_live_abcdefghijklmnopqrstuv"), (text) => out.push(text))
  expect(out[0]).toContain("postgres://mirabase_runtime:[redacted]@db:5432/mirabase")
  expect(out.join("")).not.toContain("s3cret-pass")
  expect(out.join("")).not.toContain("mb_live_abcdefghijklmnopqrstuv")
})
