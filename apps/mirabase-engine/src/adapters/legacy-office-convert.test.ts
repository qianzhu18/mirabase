import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, expect, test } from "vitest"

import { convertLegacyOffice, LegacyOfficeConversionError } from "./legacy-office-convert.js"
import { PermanentProcessingError } from "../processing-contracts/permanent.js"
import { ProviderRateLimitError } from "../processing-contracts/rate-limit.js"
import { MAX_UPLOAD_BYTES } from "./upload-limits.js"

let harness: string
let tempRoot: string

beforeEach(async () => {
  harness = await mkdtemp(join(tmpdir(), "legacy-office-test-"))
  tempRoot = join(harness, "work")
  await mkdir(tempRoot)
})

afterEach(async () => {
  await rm(harness, { recursive: true, force: true })
})

const file = { bytes: new TextEncoder().encode("original bytes"), filename: "../../private.doc", mime: "application/msword" }

async function fakeSoffice(body: string): Promise<string> {
  const executable = join(harness, "soffice")
  await writeFile(executable, `#!${process.execPath}\n`
    + 'const fs = require("node:fs"); const path = require("node:path"); const { fileURLToPath } = require("node:url");\n'
    + 'const args = process.argv.slice(2); const output = args[args.indexOf("--outdir") + 1];\n'
    + 'const format = args[args.indexOf("--convert-to") + 1].split(":")[0];\n'
    + 'const input = args[args.length - 1]; const destination = path.join(output, "input." + format);\n'
    + body, { mode: 0o700 })
  return executable
}

test("converts in a private fresh profile, retains original bytes and always removes temporary files", async () => {
  const audit = join(harness, "audit.json")
  const executable = await fakeSoffice(`
const profile = fileURLToPath(args.find(arg => arg.startsWith("-env:UserInstallation=")).slice(22));
const settings = fs.readFileSync(path.join(profile, "user", "registrymodifications.xcu"), "utf8");
fs.writeFileSync(${JSON.stringify(audit)}, JSON.stringify({ args, settings, env: process.env, mode: fs.statSync(process.cwd()).mode & 511, original: fs.readFileSync(input, "utf8") }));
fs.writeFileSync(destination, "converted");
`)
  const converted = await convertLegacyOffice(file, { executable, tempRoot })
  expect(converted).toMatchObject({ filename: "private.docx", mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" })
  expect(new TextDecoder().decode(converted.bytes)).toBe("converted")
  expect(new TextDecoder().decode(file.bytes)).toBe("original bytes")
  const observed = JSON.parse(await readFile(audit, "utf8"))
  expect(observed.mode).toBe(0o700)
  expect(observed.original).toBe("original bytes")
  expect(observed.args).toContain("--headless")
  expect(observed.settings).toContain('oor:name="DisableMacrosExecution"')
  expect(observed.settings).toContain('oor:name="BlockUntrustedRefererLinks"')
  expect(observed.env.http_proxy).toBe("http://127.0.0.1:9")
  expect(Object.keys(observed.env)).not.toContain("AWS_SECRET_ACCESS_KEY")
  expect(await readdir(tempRoot)).toEqual([])
})

test.each([
  ["non-zero exit", "process.exit(2)", "legacy_office_convert_failed"],
  ["no output despite zero exit", "", "legacy_office_convert_failed"],
  ["empty output", 'fs.writeFileSync(destination, "")', "legacy_office_convert_failed"],
  ["oversized output", 'fs.writeFileSync(destination, "123456789")', "legacy_office_output_too_large"],
  ["symlink output", 'fs.symlinkSync(input, destination)', "legacy_office_convert_failed"],
])("%s becomes typed parse failure and removes the private directory", async (_label, body, code) => {
  const executable = await fakeSoffice(body)
  const failure = await convertLegacyOffice(file, { executable, tempRoot, maxOutputBytes: 8 }).catch((error: unknown) => error)
  expect(failure).toBeInstanceOf(LegacyOfficeConversionError)
  expect(failure).toBeInstanceOf(PermanentProcessingError)
  expect(failure).toMatchObject({ code, message: expect.stringMatching(new RegExp(`^${code}:`)) })
  expect(await readdir(tempRoot)).toEqual([])
})

test("missing soffice is a typed failure and cleans the temporary input", async () => {
  await expect(convertLegacyOffice(file, { executable: join(harness, "missing"), tempRoot }))
    .rejects.toMatchObject({ code: "legacy_office_convert_unavailable" })
  expect(await readdir(tempRoot)).toEqual([])
})

test("rejects above the existing upload cap before creating temporary files", async () => {
  const bytes = Object.defineProperty(new Uint8Array([1]), "byteLength", { value: MAX_UPLOAD_BYTES + 1 })
  await expect(convertLegacyOffice({ ...file, bytes }, { executable: join(harness, "missing"), tempRoot }))
    .rejects.toMatchObject({ code: "legacy_office_input_too_large" })
  expect(await readdir(tempRoot)).toEqual([])
})

test("timeout kills soffice and its descendant process group, then cleans all temporary files", async () => {
  const started = join(harness, "descendant-started")
  const executable = await fakeSoffice(`
require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(`require("node:fs").writeFileSync(${JSON.stringify(started)}, String(process.pid)); setInterval(() => {}, 1000)`)}], { stdio: "ignore" });
setTimeout(() => fs.writeFileSync(destination, "converted"), 20000);
`)
  await expect(convertLegacyOffice(file, { executable, tempRoot, timeoutMs: 5000 }))
    .rejects.toMatchObject({ code: "legacy_office_convert_timeout" })
  const descendant = Number(await readFile(started, "utf8"))
  expect(descendant).toBeGreaterThan(0)
  try {
    await expect.poll(() => {
      try { process.kill(descendant, 0); return true }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return false; throw error }
    }, { timeout: 2000 }).toBe(false)
  } finally {
    try { process.kill(descendant, "SIGKILL") } catch { /* already reaped */ }
  }
  expect(await readdir(tempRoot)).toEqual([])
})

test("one conversion at a time across callers, with fresh profiles and queue cancellation", async () => {
  const audit = join(harness, "starts.jsonl")
  const executable = await fakeSoffice(`
fs.appendFileSync(${JSON.stringify(audit)}, JSON.stringify({ event: 1, profile: args[0] }) + "\\n");
setTimeout(() => { fs.appendFileSync(${JSON.stringify(audit)}, JSON.stringify({ event: -1 }) + "\\n"); fs.writeFileSync(destination, "converted"); }, 300);
`)
  const abort = new AbortController()
  const running = convertLegacyOffice(file, { executable, tempRoot })
  const queued = convertLegacyOffice(file, { executable, tempRoot, signal: abort.signal })
  const last = convertLegacyOffice(file, { executable, tempRoot })
  abort.abort(new Error("job cancelled"))
  await expect(queued).rejects.toThrow("job cancelled")
  await Promise.all([running, last])
  const events = (await readFile(audit, "utf8")).trim().split("\n").map((line) => JSON.parse(line))
  let active = 0
  for (const event of events) {
    active += event.event
    expect(active).toBeLessThanOrEqual(1)
  }
  expect(events.filter((event) => event.event === 1)).toHaveLength(2)
  expect(new Set(events.filter((event) => event.event === 1).map((event) => event.profile)).size).toBe(2)
  expect(await readdir(tempRoot)).toEqual([])
})

test("running job cancellation kills the process and removes its profile", async () => {
  // Generous margins: on a loaded machine starting the fake soffice alone can take seconds, and the conversion must
  // still be running when it is cancelled.
  const ready = join(harness, "ready")
  const executable = await fakeSoffice(`fs.writeFileSync(${JSON.stringify(ready)}, "ready"); setTimeout(() => fs.writeFileSync(destination, "converted"), 20000);`)
  const abort = new AbortController()
  const pending = convertLegacyOffice(file, { executable, tempRoot, signal: abort.signal, timeoutMs: 30000 })
  // Settled into a value at once, so a failure before the cancellation is reported here rather than as an unhandled
  // rejection.
  const outcome = pending.then(() => undefined, (error: unknown) => error)
  await expect.poll(async () => readFile(ready, "utf8").catch(() => ""), { timeout: 15000 }).toBe("ready")
  abort.abort(new Error("cancelled during conversion"))
  expect(String(await outcome)).toContain("cancelled during conversion")
  expect(await readdir(tempRoot)).toEqual([])
}, 40000)

test("oversized output is stopped while soffice is still running", async () => {
  const executable = await fakeSoffice('fs.writeFileSync(destination, "123456789"); setTimeout(() => {}, 20000);')
  await expect(convertLegacyOffice(file, { executable, tempRoot, maxOutputBytes: 8, timeoutMs: 5000 }))
    .rejects.toMatchObject({ code: "legacy_office_output_too_large" })
  expect(await readdir(tempRoot)).toEqual([])
})

test("queue saturation is retryable, removes its waiter and preserves the active conversion's slot", async () => {
  const executable = await fakeSoffice('setTimeout(() => fs.writeFileSync(destination, "converted"), 300);')
  const active = convertLegacyOffice(file, { executable, tempRoot })
  const failure = await convertLegacyOffice(file, { executable, tempRoot, timeoutMs: 10 }).catch((error: unknown) => error)
  await active
  expect(failure).toBeInstanceOf(ProviderRateLimitError)
  expect(failure).not.toBeInstanceOf(PermanentProcessingError)
  expect(failure).toMatchObject({ message: "legacy_office_convert_busy: conversion queue wait exceeded", retryAfterSeconds: 90 })
  await expect(convertLegacyOffice(file, { executable, tempRoot })).resolves.toMatchObject({ filename: "private.docx" })
  expect(await readdir(tempRoot)).toEqual([])
})

test("temporary directory failures are typed and release the conversion slot", async () => {
  const executable = await fakeSoffice('fs.writeFileSync(destination, "converted");')
  await expect(convertLegacyOffice(file, { executable, tempRoot: join(harness, "missing") }))
    .rejects.toMatchObject({ code: "legacy_office_convert_failed" })
  await expect(convertLegacyOffice(file, { executable, tempRoot })).resolves.toMatchObject({ filename: "private.docx" })
})
