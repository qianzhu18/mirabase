import { readdirSync, readFileSync } from "node:fs"
import { join, relative } from "node:path"

import { runInTenantScope } from "@mirabase/database"
import { PermanentProcessingError } from "@mirabase/document-parsing"
import { zipSync } from "fflate"
import { afterAll, afterEach, describe, expect, test } from "vitest"

import { runWithFields } from "../observability/context.js"
import { captureLogs } from "../observability/logger.js"
import { MARKUP_LIMITS, MarkupTooComplexError, markupShape, parseHtml } from "./dom.js"
import { extractArticle } from "./extract-article.js"
import { ExtractionBusyError, ExtractionMemoryError, ExtractionPool, ExtractionTimeoutError, SMALL_INPUT_BYTES, extractionBudgetMs, type WorkerFactory } from "./extraction-pool.js"
import { configureExtraction, extractionLimitsFromEnv, extractionPool, isolatedArticle, isolatedTextFile, runExtraction } from "./extraction.js"
import { parseHtmlFile, parseOfficeFile, parseOfficeFileIsolated } from "./parsers.js"
import { Worker } from "node:worker_threads"

// All code that parses untrusted bytes runs in an isolated thread with time and memory limits (`extraction.ts`), and
// nesting is measured before a DOM is built (`dom.ts`). These tests pin three things: pathological inputs finish in
// milliseconds; a timeout, out-of-memory or cancel in the pool drops only that job and leaves the main event loop
// unaffected; and nothing in the pipeline calls a parser without isolation.

const encoder = new TextEncoder()
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
const nested = (kib: number, unit = "<a>"): string => unit.repeat(Math.floor(kib * 1024 / unit.length))
const workbook = (sheet: string): Uint8Array => zipSync({
  "[Content_Types].xml": encoder.encode("<Types/>"),
  "xl/workbook.xml": encoder.encode('<workbook><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>'),
  "xl/_rels/workbook.xml.rels": encoder.encode('<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>'),
  "xl/worksheets/sheet1.xml": encoder.encode(sheet),
}, { level: 9 })

/** Runs `work` while sampling the main thread's event loop every 5 ms; returns the result and the worst gap seen. */
async function withLoopLag<T>(work: () => Promise<T>): Promise<{ readonly value: T | undefined; readonly error: unknown; readonly lagMs: number; readonly elapsedMs: number }> {
  let last = performance.now()
  let worst = 0
  const timer = setInterval(() => {
    const now = performance.now()
    worst = Math.max(worst, now - last - 5)
    last = now
  }, 5)
  const started = performance.now()
  try {
    const value = await work()
    return { value, error: undefined, lagMs: worst, elapsedMs: performance.now() - started }
  } catch (error) {
    return { value: undefined, error, lagMs: worst, elapsedMs: performance.now() - started }
  } finally {
    clearInterval(timer)
  }
}

afterAll(async () => { await configureExtraction(undefined) })

describe("pathological nesting inputs", () => {
  test("2 MiB of nested <a> in a worksheet (a 2.7 KB upload) is rejected at once as unsupported_input", async () => {
    const poisoned = workbook(`<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>x</t></is></c></row></sheetData>${nested(2048)}`)
    expect(poisoned.byteLength).toBeLessThan(4096)
    for (const parse of [parseOfficeFile, parseOfficeFileIsolated]) {
      const started = performance.now()
      await expect(parse({ filename: "a.xlsx", mime: XLSX, bytes: poisoned })).rejects.toThrow(/^unsupported_input: .*more than 256 levels deep/u)
      expect(performance.now() - started).toBeLessThan(2_000)
    }
  })

  test("2 MiB of nested <sheets> in workbook.xml is rejected at once too", async () => {
    const poisoned = zipSync({
      "[Content_Types].xml": encoder.encode("<Types/>"),
      "xl/workbook.xml": encoder.encode(`<workbook>${nested(2048, "<sheets>")}`),
      "xl/_rels/workbook.xml.rels": encoder.encode("<Relationships/>"),
      "xl/worksheets/sheet1.xml": encoder.encode("<worksheet><sheetData/></worksheet>"),
    }, { level: 9 })
    const started = performance.now()
    await expect(parseOfficeFileIsolated({ filename: "a.xlsx", mime: XLSX, bytes: poisoned })).rejects.toBeInstanceOf(PermanentProcessingError)
    expect(performance.now() - started).toBeLessThan(2_000)
  })

  test("8 KiB of nested <div> skips Readability, and the HTML file falls back to linear tag stripping with its text intact", async () => {
    for (const kib of [2, 4, 8, 64]) {
      const html = `<html><head><title>t</title></head><body>${nested(kib, "<div>")}hello</body></html>`
      let started = performance.now()
      expect(extractArticle(html, "https://example.com/")).toBeUndefined()
      expect(performance.now() - started).toBeLessThan(500)
      started = performance.now()
      const file = { filename: "a.html", mime: "text/html", bytes: encoder.encode(html) }
      const document = parseHtmlFile(file)
      expect(document.content).toBe("hello")
      expect(document.meta?.["extractor"]).toBe("html-text")
      expect(await isolatedTextFile(file)).toEqual(document)
      expect(performance.now() - started).toBeLessThan(1_000)
    }
  })

  test("normal pages and spreadsheets give identical results through the isolated thread and in-thread", async () => {
    const page = `<html><head><title>Hello</title></head><body><article>${"<p>Some sentence here, with commas, and more words to read.</p>".repeat(30)}</article></body></html>`
    expect(await isolatedArticle(page, "https://e.com/a")).toEqual(extractArticle(page, "https://e.com/a"))
    const sheet = workbook('<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>name</t></is></c><c r="B1" t="inlineStr"><is><t>n</t></is></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>a</t></is></c><c r="B2"><v>3</v></c></row></sheetData></worksheet>')
    const file = { filename: "a.xlsx", mime: XLSX, bytes: sheet }
    expect(await parseOfficeFileIsolated(file)).toEqual(await parseOfficeFile(file))
  })
})

describe("dom.ts: measures the shape linkedom would build before building it", () => {
  test("depth, element count and attribute count each have a limit, and markup over a limit builds no DOM", () => {
    expect(markupShape("<a><b/><c><d></d></c></a>", "xml")).toEqual({ depth: 3, elements: 4 })
    // Implicit closing matches linkedom: an unclosed <p> is closed by the next <p>, and <br> is a void element.
    expect(markupShape(`<body>${"<p>x".repeat(1000)}<br><br></body>`, "html").depth).toBeLessThanOrEqual(3)
    const deep = (n: number): string => `${"<div>".repeat(n)}x`
    expect(markupShape(deep(MARKUP_LIMITS.html.depth), "html").depth).toBe(MARKUP_LIMITS.html.depth)
    expect(() => markupShape(deep(MARKUP_LIMITS.html.depth + 1), "html")).toThrow(MarkupTooComplexError)
    expect(() => parseHtml(deep(MARKUP_LIMITS.html.depth + 1))).toThrow(/more than 256 levels deep/u)
    const attributes = `<a ${Array.from({ length: MARKUP_LIMITS.xml.attributes + 1 }, (_, i) => `a${String(i)}="1"`).join(" ")}/>`
    expect(() => markupShape(attributes, "xml")).toThrow(/more than 1024 attributes/u)
  })

  test("measuring the shape is linear: it stops once depth exceeds the limit, so 8 MiB of nesting takes milliseconds", () => {
    const started = performance.now()
    expect(() => markupShape(nested(8 * 1024), "xml")).toThrow(MarkupTooComplexError)
    expect(() => markupShape(nested(8 * 1024, "<div>"), "html")).toThrow(MarkupTooComplexError)
    expect(performance.now() - started).toBeLessThan(200)
  })
})

describe("extraction-pool: a timeout, out-of-memory or cancel drops only that job", () => {
  afterEach(async () => { await configureExtraction(undefined) })

  test("the budget scales with input size: 20 seconds plus 1 second per MiB", () => {
    const limits = extractionLimitsFromEnv({})
    expect(extractionBudgetMs(limits, 2_700)).toBe(21_000)
    expect(extractionBudgetMs(limits, 100 * 1024 * 1024)).toBe(120_000)
    expect(() => extractionLimitsFromEnv({ MIRABASE_EXTRACTION_TIMEOUT_MS: "0" })).toThrow(/MIRABASE_EXTRACTION_TIMEOUT_MS/u)
    expect(() => extractionLimitsFromEnv({ MIRABASE_EXTRACTION_THREADS: "x" })).toThrow(/MIRABASE_EXTRACTION_THREADS/u)
  })

  test("a parse over budget is killed and fails with extraction_timeout, the event loop is never blocked, and the next job runs on a new thread", async () => {
    await configureExtraction({ threads: 1, baseBudgetMs: 150, budgetPerMiBMs: 0 })
    await extractionPool().warm()
    // Valid but heavy input: 70,000 paragraphs (3.7 MiB, within `ARTICLE_MAX_HTML_CHARS`) take Readability over a
    // second.
    const heavy = `<html><body><article>${"<p>hello world sentence here, with commas, and more.</p>".repeat(70_000)}</article></body></html>`
    const outcome = await withLoopLag(() => isolatedArticle(heavy, "https://e.com/"))
    expect(outcome.error).toBeInstanceOf(ExtractionTimeoutError)
    expect((outcome.error as Error).message).toMatch(/^extraction_timeout: /u)
    expect(outcome.elapsedMs).toBeLessThan(1_500)
    expect(outcome.lagMs).toBeLessThan(50)
    expect(await isolatedArticle("<html><body><article><p>short</p></article></body></html>", "https://e.com/")).toBeUndefined()
  })

  test("a cancel (the job's abort signal) ends the running parse at once", async () => {
    await configureExtraction({ threads: 1, baseBudgetMs: 60_000 })
    const heavy = `<html><body><article>${"<p>hello world sentence here, with commas, and more.</p>".repeat(70_000)}</article></body></html>`
    const controller = new AbortController()
    const running = runExtraction("article", [heavy, "https://e.com/"], { signal: controller.signal })
    setTimeout(() => { controller.abort(new Error("job cancelled")) }, 100)
    const started = performance.now()
    await expect(running).rejects.toThrow("job cancelled")
    expect(performance.now() - started).toBeLessThan(1_000)
  })

  test("a thread that runs out of memory fails only its job (document_too_large) and the pool starts a new thread", async () => {
    const hog = `
      const { parentPort } = require("node:worker_threads");
      parentPort.on("message", (request) => {
        if (request.op === "hog") { const keep = []; for (;;) keep.push(new Array(1e6).fill(Math.random())) }
        parentPort.postMessage({ type: "done", id: request.id, value: "ok" });
      });
      parentPort.postMessage({ type: "ready" });`
    const spawn: WorkerFactory = (limits) => new Worker(hog, { eval: true, resourceLimits: { maxOldGenerationSizeMb: limits.memoryMb } })
    const pool = new ExtractionPool({ threads: 1, baseBudgetMs: 30_000, budgetPerMiBMs: 0, memoryMb: 32 }, spawn)
    try {
      await expect(pool.run("hog", [], { inputBytes: 0 })).rejects.toBeInstanceOf(ExtractionMemoryError)
      expect(await pool.run("echo", [], { inputBytes: 0 })).toBe("ok")
    } finally {
      await pool.close()
    }
  })

  test("logs recorded in the thread are handed back and written in the caller's context on the main thread", async () => {
    const logs = captureLogs()
    try {
      // anydoc cannot read this package; falling back to the built-in extraction logs office.anydoc_failed.
      const broken = zipSync({ "[Content_Types].xml": encoder.encode("<Types/>"), "word/document.xml": encoder.encode("<w:document><w:body><w:p><w:r><w:t>hi</w:t></w:r></w:p></w:body></w:document>") })
      await runWithFields({ job_id: "job_relay" }, () => parseOfficeFileIsolated({ filename: "a.docx", mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", bytes: broken })).catch(() => undefined)
    } finally {
      logs.restore()
    }
    const relayed = logs.lines().filter((line) => line["event"] === "office.anydoc_failed")
    expect(relayed).toHaveLength(1)
    expect(relayed[0]).toMatchObject({ job_id: "job_relay", office_format: "docx" })
  })
})

describe("extraction-pool: fair queuing", () => {
  // A stub worker: `sleep` holds the thread for `ms` and answers with its label. No parser, so the test is fast and
  // the order is decided by the queue alone.
  const sleeper = `
    const { parentPort } = require("node:worker_threads");
    parentPort.on("message", (request) => {
      const [ms, label] = request.args;
      setTimeout(() => parentPort.postMessage({ type: "done", id: request.id, value: label }), ms);
    });
    parentPort.postMessage({ type: "ready" });`
  const spawnSleeper: WorkerFactory = () => new Worker(sleeper, { eval: true })
  const LARGE = SMALL_INPUT_BYTES + 1

  async function order(pool: ExtractionPool, submit: (run: (label: string, bytes: number) => Promise<unknown>) => void): Promise<string[]> {
    const done: string[] = []
    const pending: Promise<unknown>[] = []
    submit((label, bytes) => {
      const task = pool.run("sleep", [40, label], { inputBytes: bytes }).then((value) => { done.push(String(value)) })
      pending.push(task)
      return task
    })
    await Promise.all(pending)
    return done
  }

  test("a small input waits behind the large parse already running, not behind the whole queue of large ones", async () => {
    const pool = new ExtractionPool({ threads: 1, baseBudgetMs: 30_000, budgetPerMiBMs: 0, memoryMb: 64 }, spawnSleeper)
    try {
      await pool.warm()
      const done = await order(pool, (run) => {
        for (const label of ["big-1", "big-2", "big-3"]) void run(label, LARGE)
        void run("small", 20)
      })
      expect(done).toEqual(["big-1", "small", "big-2", "big-3"])
    } finally {
      await pool.close()
    }
  })

  test("one tenant's queue does not hold up another tenant; within a lane the order stays first in, first out", async () => {
    const pool = new ExtractionPool({ threads: 1, baseBudgetMs: 30_000, budgetPerMiBMs: 0, memoryMb: 64 }, spawnSleeper)
    try {
      await pool.warm()
      const done = await order(pool, (run) => {
        runInTenantScope("tenant-a", () => { for (const label of ["a-1", "a-2", "a-3", "a-4"]) void run(label, 20) })
        runInTenantScope("tenant-b", () => { for (const label of ["b-1", "b-2"]) void run(label, 20) })
      })
      expect(done).toEqual(["a-1", "b-1", "a-2", "b-2", "a-3", "a-4"])
    } finally {
      await pool.close()
    }
  })

  test("the queue is bounded: past it a parse fails at once with a retryable error, and an abort frees its place", async () => {
    const pool = new ExtractionPool({ threads: 1, baseBudgetMs: 30_000, budgetPerMiBMs: 0, memoryMb: 64 }, spawnSleeper, { maxQueued: 2 })
    try {
      await pool.warm()
      const running = pool.run("sleep", [60, "running"], { inputBytes: 0 })
      const controller = new AbortController()
      const first = pool.run("sleep", [1, "q-1"], { inputBytes: 0, signal: controller.signal })
      const second = pool.run("sleep", [1, "q-2"], { inputBytes: 0 })
      const refused = pool.run("sleep", [1, "q-3"], { inputBytes: 0 })
      await expect(refused).rejects.toBeInstanceOf(ExtractionBusyError)
      await expect(refused).rejects.not.toBeInstanceOf(PermanentProcessingError)
      controller.abort(new Error("cancelled"))
      await expect(first).rejects.toThrow("cancelled")
      const third = pool.run("sleep", [1, "q-3"], { inputBytes: 0 })
      expect(await Promise.all([running, second, third])).toEqual(["running", "q-2", "q-3"])
    } finally {
      await pool.close()
    }
  })
})

describe("the pipeline does not bypass isolation", () => {
  const SRC = join(import.meta.dirname, "..")
  const runtimeFiles = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return entry.name === "testing" ? [] : runtimeFiles(path)
    return /\.ts$/u.test(entry.name) && !/\.test\.ts$|test-support|fixture/u.test(entry.name) ? [path] : []
  })
  const files = runtimeFiles(SRC).map((path) => ({ path: relative(SRC, path), source: readFileSync(path, "utf8") }))

  test("only dom.ts imports linkedom and only extract-article.ts imports Readability", () => {
    expect(files.filter((file) => /from\s+["']linkedom["']/u.test(file.source)).map((file) => file.path)).toEqual(["adapters/dom.ts"])
    expect(files.filter((file) => /from\s+["']@mozilla\/readability["']/u.test(file.source)).map((file) => file.path)).toEqual(["adapters/extract-article.ts"])
  })

  /**
   * Functions that parse untrusted bytes in the current thread. Parsers may call each other, since they run together in
   * the isolated thread; all other runtime code goes through `extraction.ts`. A new parser must be added to this list
   * and to `extraction-tasks.ts`.
   */
  const IN_THREAD_PARSERS = [
    "parseOfficeFile", "parseOoxmlFile", "parseTextFile", "parseHtmlFile", "parseEbook", "parseEmailFile", "extractArticle",
    "extractCoverUrl", "extractReadableArticle", "sanitizeStyledSnapshot", "createPdfTextExtractor", "xlsxTables", "parseTable",
    "parseXmind", "parseSubtitle", "parseSvgFile", "htmlToPlainText", "parseHtml", "parseXml", "parseIntakeXml",
  ]
  /** The parser modules themselves; calls between them happen inside the isolated thread. */
  const PARSER_MODULES = new Set([
    "adapters/parsers.ts", "adapters/email.ts", "adapters/ebook.ts", "adapters/ebook-common.ts", "adapters/ebook-mobi.ts",
    "adapters/extract-article.ts", "adapters/article-anchors.ts", "adapters/table.ts", "adapters/table-xlsx.ts", "adapters/xmind.ts",
    "adapters/subtitle.ts", "adapters/web-archive.ts", "adapters/styled-snapshot.ts", "adapters/intake-xml.ts", "adapters/dom.ts",
    "adapters/extraction-tasks.ts", "processing/url-snapshot.ts",
  ])
  /** Direct callers outside the parsers, each with its reason. */
  const EXEMPT: Readonly<Record<string, string>> = {
    // Operator probes: self-check the fetch chain against fixed fake pages, without user content.
    "processing/extraction-probes.ts": "fixed probe pages, not user content",
  }

  test("runtime code outside the parsers does not call parsers directly", () => {
    const call = new RegExp(`(?<![\\w.])(?:${IN_THREAD_PARSERS.join("|")})\\(`, "u")
    const offenders = files
      .filter((file) => !PARSER_MODULES.has(file.path) && EXEMPT[file.path] === undefined)
      .flatMap((file) => file.source.split("\n").flatMap((line, index) =>
        call.test(line) && !/^\s*(?:\/\/|\*|export (?:async )?function)/u.test(line) ? [`${file.path}:${String(index + 1)}: ${line.trim()}`] : []))
    expect(offenders).toEqual([])
  })

  test("synchronous parsing in parsers.ts appears only in functions the isolated thread runs; pipeline entry points (parseUrl, parsePdf) go through extraction.ts", () => {
    const parsers = files.find((file) => file.path === "adapters/parsers.ts")?.source ?? ""
    const adapters = parsers.slice(parsers.indexOf("export function createParserAdaptersFromEnv"))
    expect(adapters).not.toMatch(/(?<![\w.])extractArticle\(/u)
    expect(adapters).toMatch(/isolatedArticle\(/u)
    expect(adapters).toMatch(/isolatedPdfTextExtractor\(\)/u)
  })
})
