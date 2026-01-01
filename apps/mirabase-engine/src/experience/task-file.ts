import type { ParsedTrace, TaskOutcome, TaskStep } from "./trace-steps.js"

/**
 * The task record file, `/.mirabase/tasks/<yyyy-mm>/<task_id>.md`, or the same directory inside the
 * author's write root when the author has one (`cloud-api/task-record.ts`). The file is the canonical record:
 * versions, permissions, export, purge and `as_of` come from the file system. Anything derived from it later (an index
 * table, links) must be rebuildable from these bytes, so the format is parsed back by `readTaskFile` and the pair is
 * tested as a round trip.
 *
 * Layout, in this order, so caller text can never shadow a structured part:
 * 1. Front matter: `---`, then one `key: <JSON>` line per key (JSON is valid YAML flow, and JSON-encoding means no value
 *    can contain a newline or a `---` line), then `---`.
 * 2. `## Steps`: the human-readable list. Commands and paths are single-line code spans.
 * 3. One fenced block with info string `json mirabase-steps`: the structured steps and removed calls.
 * 4. `## Goal`: the full prompt inside a fence longer than any backtick run in it.
 *
 * Rendering is pure: the same input gives the same bytes.
 */

export const TASK_FILE_FORMAT = "task/1"
export const TASKS_DIRECTORY = "/.mirabase/tasks"
/** The front matter keeps at most this many code points of the goal; the body keeps the whole prompt. */
export const GOAL_FRONT_MATTER_CHARS = 500
const STEPS_INFO = "json mirabase-steps"

export type ResolvedFile = {
  readonly path: string
  readonly roles: readonly ("read" | "edit")[]
  /** The Space path the project path maps to. */
  readonly space_path: string
  /** Present when the Space holds a live file there that the author could read when the record was written. */
  readonly entry_id?: string
  readonly version_id?: string
}

export type TaskRecord = {
  readonly id: string
  readonly author: string
  readonly client?: string | undefined
  readonly task_kind?: string | undefined
  readonly tags: readonly string[]
  readonly started_at: string
  readonly ended_at: string
  readonly prompt: string
  readonly verify?: { readonly command: string; readonly exit_code: number } | undefined
  readonly outcome: TaskOutcome & { readonly evidence?: string }
  readonly files: readonly ResolvedFile[]
  readonly tool_calls: number
  readonly parsed: Pick<ParsedTrace, "steps" | "removed">
}

/**
 * `task_<id>` → `/.mirabase/tasks/2026-11/task_<id>.md`; the month is the trace's end, in UTC. With `under` (the
 * directory a member's writes are confined to) the same directory is placed inside it:
 * `/team/.mirabase/tasks/2026-11/task_<id>.md`.
 */
export function taskFilePath(taskId: string, endedAt: string, under?: string): string {
  const base = under === undefined || under === "/" ? "" : under
  return `${base}${TASKS_DIRECTORY}/${new Date(endedAt).toISOString().slice(0, 7)}/${taskId}.md`
}

function codePoints(text: string, limit: number): string {
  const points = [...text]
  return points.length <= limit ? text : points.slice(0, limit).join("")
}

function longestRun(text: string, char: string): number {
  let longest = 0
  let current = 0
  for (const c of text) {
    current = c === char ? current + 1 : 0
    longest = Math.max(longest, current)
  }
  return longest
}

/** A CommonMark code span that cannot be closed by the text inside it; newlines become spaces. */
export function codeSpan(text: string): string {
  const flat = text.replace(/[\r\n]+/gu, " ")
  const ticks = "`".repeat(longestRun(flat, "`") + 1)
  const pad = flat.startsWith("`") || flat.endsWith("`") || flat === "" ? " " : ""
  return `${ticks}${pad}${flat}${pad}${ticks}`
}

function fenced(text: string, info = ""): string {
  const fence = "`".repeat(Math.max(3, longestRun(text, "`") + 1))
  return `${fence}${info}\n${text}\n${fence}`
}

function stepLine(step: TaskStep): string {
  const files = (step.files ?? []).map(codeSpan).join(", ")
  const suffix = step.after_verify === true ? " (after the verify run)" : ""
  switch (step.action) {
    case "inspect": {
      const searched = step.searches === undefined ? "" : `${files === "" ? "" : "; "}${String(step.searches)} search${step.searches === 1 ? "" : "es"}`
      return `${String(step.index)}. **inspect**: ${files === "" ? "" : `read ${files}`}${searched}${suffix}`
    }
    case "edit":
      return `${String(step.index)}. **edit**: ${files}${suffix}`
    case "run":
    case "verify":
      return `${String(step.index)}. **${step.action}**: ${codeSpan(step.command ?? "")} → exit ${String(step.exit_code ?? 0)}${suffix}`
    case "other":
      return `${String(step.index)}. **other**: ${step.tools.map(codeSpan).join(", ")}${suffix}`
  }
}

/** The bytes of a task file. */
export function renderTaskFile(record: TaskRecord): string {
  const front: [string, unknown][] = [
    ["id", record.id],
    ["source", "trace"],
    ["goal", codePoints(record.prompt, GOAL_FRONT_MATTER_CHARS)],
    ...(record.task_kind === undefined ? [] : [["task_kind", record.task_kind] as [string, unknown]]),
    ["tags", record.tags],
    ["author", record.author],
    ...(record.client === undefined ? [] : [["client", record.client] as [string, unknown]]),
    ["started_at", record.started_at],
    ["ended_at", record.ended_at],
    ["outcome", record.outcome],
    ...(record.verify === undefined ? [] : [["verify", record.verify] as [string, unknown]]),
    ["files", record.files],
    ["counts", { tool_calls: record.tool_calls, steps: record.parsed.steps.length, dead_ends_removed: record.parsed.removed.length }],
  ]
  const lines = [
    "---",
    `mirabase: ${TASK_FILE_FORMAT}`,
    ...front.map(([key, value]) => `${key}: ${JSON.stringify(value)}`),
    "---",
    "## Steps",
    "",
    ...(record.parsed.steps.length === 0 ? ["(no steps)"] : record.parsed.steps.map(stepLine)),
    "",
    ...(record.parsed.removed.length === 0 ? [] : [
      `Removed as dead ends: ${record.parsed.removed.map((removed) => `call ${String(removed.call + 1)} ${codeSpan(removed.tool)} (${removed.reason})`).join("; ")}.`,
      "",
    ]),
    fenced(JSON.stringify({ steps: record.parsed.steps, removed: record.parsed.removed }), STEPS_INFO),
    "",
    "## Goal",
    "",
    fenced(record.prompt),
    "",
  ]
  return lines.join("\n")
}

export type ReadTaskFile = {
  readonly front: Readonly<Record<string, unknown>>
  readonly steps: readonly TaskStep[]
  readonly removed: ParsedTrace["removed"]
}

export class TaskFileInvalidError extends Error {
  constructor(readonly field: string) {
    super(`task file is not valid at ${field}`)
  }
}

/**
 * Reads a task file back. Strict: anything not written by `renderTaskFile` (an unknown format, a front matter line that
 * is not `key: <JSON>`, a missing steps block) throws `TaskFileInvalidError` naming the part, which is how a hand-written
 * file is told apart.
 */
export function readTaskFile(text: string): ReadTaskFile {
  const lines = text.split("\n")
  if (lines[0] !== "---" || lines[1] !== `mirabase: ${TASK_FILE_FORMAT}`) throw new TaskFileInvalidError("mirabase")
  const end = lines.indexOf("---", 2)
  if (end < 0) throw new TaskFileInvalidError("front_matter")
  const front: Record<string, unknown> = {}
  for (const line of lines.slice(2, end)) {
    const colon = line.indexOf(": ")
    const key = colon < 0 ? "" : line.slice(0, colon)
    if (!/^[a-z_]+$/u.test(key)) throw new TaskFileInvalidError("front_matter")
    try {
      front[key] = JSON.parse(line.slice(colon + 2)) as unknown
    } catch {
      throw new TaskFileInvalidError(key)
    }
  }
  // The first fence carrying the steps info string after the front matter; the prompt comes after it.
  const open = lines.findIndex((line, index) => index > end && /^`{3,}json mirabase-steps$/u.test(line))
  const body = open < 0 ? undefined : lines[open + 1]
  if (body === undefined) throw new TaskFileInvalidError("steps")
  let parsed: unknown
  try {
    parsed = JSON.parse(body) as unknown
  } catch {
    throw new TaskFileInvalidError("steps")
  }
  if (parsed === null || typeof parsed !== "object" || !Array.isArray((parsed as { steps?: unknown }).steps)
    || !Array.isArray((parsed as { removed?: unknown }).removed)) {
    throw new TaskFileInvalidError("steps")
  }
  const { steps, removed } = parsed as { steps: TaskStep[]; removed: ParsedTrace["removed"] }
  return { front, steps, removed }
}

/** The bytes every task file starts with (`renderTaskFile`). */
const TASK_FILE_HEAD = `---\nmirabase: ${TASK_FILE_FORMAT}\n`
/** Front matter is read from this many leading bytes at most: the goal is capped, the `files` line comes after `author`. */
const FRONT_MATTER_SCAN_BYTES = 65_536

/**
 * Whether file bytes declare a task record (they start with `---` and `mirabase: task/1`), and the `author` their front
 * matter names. Undefined when the bytes do not declare one. `author` is undefined when the line is missing, is not
 * `author: <JSON string>`, or lies past the scanned bytes: a declared record without a readable author is treated as
 * claiming no one, which only the caller's own author satisfies nowhere (see `file-write.ts`).
 */
export function taskFileFrontMatter(bytes: Uint8Array): { readonly author: string | undefined } | undefined {
  const head = new TextDecoder().decode(bytes.subarray(0, FRONT_MATTER_SCAN_BYTES))
  if (!head.startsWith(TASK_FILE_HEAD)) return undefined
  const lines = head.split("\n")
  const end = lines.indexOf("---", 2)
  for (const line of lines.slice(2, end < 0 ? lines.length : end)) {
    if (!line.startsWith("author: ")) continue
    try {
      const value: unknown = JSON.parse(line.slice("author: ".length))
      return { author: typeof value === "string" ? value : undefined }
    } catch {
      return { author: undefined }
    }
  }
  return { author: undefined }
}
