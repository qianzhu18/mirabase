import { Worker } from "node:worker_threads"

import type { FilePayload, ParsedDocument, PdfTextExtractor } from "@mirabase/document-parsing"

import { currentJobSignal } from "../jobs/job-signal.js"
import { DEFAULT_EXTRACTION_LIMITS, ExtractionPool, type ExtractionLimits } from "./extraction-pool.js"
import type { ExtractionOp, ExtractionTasks } from "./extraction-tasks.js"

/**
 * The pipeline's way into the parsers of uploaded and fetched bytes: each call runs in the extraction worker pool
 * (`extraction-pool.ts`) under a wall-clock and memory budget, never on the event loop. The parsers themselves stay plain
 * synchronous or async functions (`extraction-tasks.ts`), so their tests call them directly.
 *
 * Configuration is read from the process environment once, on first use:
 * - `MIRABASE_EXTRACTION_THREADS` (default: 2, or 1 on a single-core machine): parses that run at once;
 * - `MIRABASE_EXTRACTION_TIMEOUT_MS` (default 20000): the base budget; each MiB of input adds 1 s;
 * - `MIRABASE_EXTRACTION_MEMORY_MB` (default 1024): the heap limit of each worker thread.
 */

const ENV = {
  threads: "MIRABASE_EXTRACTION_THREADS",
  timeout: "MIRABASE_EXTRACTION_TIMEOUT_MS",
  memory: "MIRABASE_EXTRACTION_MEMORY_MB",
} as const

function positiveInteger(env: Readonly<Record<string, string | undefined>>, name: string, fallback: number, max: number): number {
  const raw = env[name]?.trim()
  if (raw === undefined || raw === "") return fallback
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < 1 || value > max) throw new Error(`${name} must be an integer between 1 and ${String(max)}, got ${JSON.stringify(raw)}`)
  return value
}

/** The limits this environment asks for. Throws on a malformed value, so startup can call it to fail fast. */
export function extractionLimitsFromEnv(env: Readonly<Record<string, string | undefined>> = process.env): ExtractionLimits {
  return {
    threads: positiveInteger(env, ENV.threads, DEFAULT_EXTRACTION_LIMITS.threads, 32),
    baseBudgetMs: positiveInteger(env, ENV.timeout, DEFAULT_EXTRACTION_LIMITS.baseBudgetMs, 3_600_000),
    budgetPerMiBMs: DEFAULT_EXTRACTION_LIMITS.budgetPerMiBMs,
    memoryMb: positiveInteger(env, ENV.memory, DEFAULT_EXTRACTION_LIMITS.memoryMb, 65_536),
  }
}

/**
 * Running from TypeScript source (tests): Node loads `.ts` itself, but the source imports siblings as `.js`. A tiny
 * bootstrap registers in-thread module hooks that resolve a missing `./x.js` to `./x.ts` and strip types (transform mode:
 * the sources use parameter properties), then imports the worker. Built code (`dist/`) loads the `.js` worker directly.
 */
const SOURCE_BOOTSTRAP = `
const { registerHooks, stripTypeScriptTypes } = require("node:module");
const { readFileSync } = require("node:fs");
const { fileURLToPath } = require("node:url");
const { workerData } = require("node:worker_threads");
const emitWarning = process.emitWarning;
process.emitWarning = (warning, ...rest) => {
  if (String(warning).includes("stripTypeScriptTypes")) return;
  return emitWarning.call(process, warning, ...rest);
};
registerHooks({
  resolve(specifier, context, next) {
    try { return next(specifier, context); } catch (error) {
      if (error && error.code === "ERR_MODULE_NOT_FOUND" && /^\\.{1,2}\\//.test(specifier) && specifier.endsWith(".js")) {
        return next(specifier.slice(0, -3) + ".ts", context);
      }
      throw error;
    }
  },
  load(url, context, next) {
    if (!url.startsWith("file:") || !url.endsWith(".ts")) return next(url, context);
    const source = stripTypeScriptTypes(readFileSync(fileURLToPath(url), "utf8"), { mode: "transform", sourceUrl: url });
    return { format: "module", source, shortCircuit: true };
  },
});
import(workerData.entry);
`

function spawnWorker(limits: ExtractionLimits): Worker {
  const resourceLimits = { maxOldGenerationSizeMb: limits.memoryMb, maxYoungGenerationSizeMb: 64 }
  if (import.meta.url.endsWith(".ts")) {
    const entry = new URL("./extraction-worker.ts", import.meta.url).href
    return new Worker(SOURCE_BOOTSTRAP, { eval: true, workerData: { entry }, resourceLimits })
  }
  return new Worker(new URL("./extraction-worker.js", import.meta.url), { resourceLimits })
}

let pool: ExtractionPool | undefined
let override: ExtractionLimits | undefined

/** The process-wide pool, created on first use. */
export function extractionPool(): ExtractionPool {
  pool ??= new ExtractionPool(override ?? extractionLimitsFromEnv(), spawnWorker)
  return pool
}

/** Tests: replace the limits (closing the current pool); `undefined` returns to the environment's. */
export async function configureExtraction(limits: Partial<ExtractionLimits> | undefined): Promise<void> {
  const previous = pool
  pool = undefined
  override = limits === undefined ? undefined : { ...extractionLimitsFromEnv(), ...limits }
  await previous?.close()
}

function inputBytes(args: readonly unknown[]): number {
  let total = 0
  for (const arg of args) {
    if (typeof arg === "string") total += arg.length
    else if (arg instanceof Uint8Array) total += arg.byteLength
    else if (arg !== null && typeof arg === "object" && (arg as { readonly bytes?: unknown }).bytes instanceof Uint8Array) {
      total += ((arg as { readonly bytes: Uint8Array }).bytes).byteLength
    }
  }
  return total
}

/** Runs one parser in the pool. Inside a job, the job's cancellation terminates it. */
export async function runExtraction<K extends ExtractionOp>(
  op: K,
  args: Parameters<ExtractionTasks[K]>,
  options: { readonly signal?: AbortSignal } = {},
): Promise<Awaited<ReturnType<ExtractionTasks[K]>>> {
  const signal = options.signal ?? currentJobSignal()
  const value = await extractionPool().run(op, args, { inputBytes: inputBytes(args), ...(signal === undefined ? {} : { signal }) })
  return value as Awaited<ReturnType<ExtractionTasks[K]>>
}

// File bytes cross to the worker as a copy (structured clone); the caller keeps its own.
export const isolatedOoxmlFile = (file: FilePayload): Promise<ParsedDocument> => runExtraction("ooxmlFile", [file])
export const isolatedTextFile = (file: FilePayload): Promise<ParsedDocument> => runExtraction("textFile", [file])
export const isolatedEbookFile = (file: FilePayload): Promise<ParsedDocument> => runExtraction("ebook", [file])
export const isolatedEmailFile = (file: FilePayload): Promise<ParsedDocument> => runExtraction("email", [file])
export const isolatedArticle = (html: string, url: string): ReturnType<typeof runExtraction<"article">> => runExtraction("article", [html, url])
export const isolatedPageText = (html: string, url: string): ReturnType<typeof runExtraction<"pageText">> => runExtraction("pageText", [html, url])
export const isolatedCoverUrl = (html: string, url: string): Promise<string | undefined> => runExtraction("coverUrl", [html, url])
export const isolatedStyledSnapshot = (input: unknown): Promise<string | undefined> => runExtraction("styledSnapshot", [input])
export const isolatedReadableArticle = (html: string): ReturnType<typeof runExtraction<"readableArticle">> => runExtraction("readableArticle", [html])

/** The PDF text step of the media parsers (OCR of scanned pages stays a host command on this thread). */
export function isolatedPdfTextExtractor(): PdfTextExtractor {
  return { extract: (file) => runExtraction("pdfText", [file]) }
}
