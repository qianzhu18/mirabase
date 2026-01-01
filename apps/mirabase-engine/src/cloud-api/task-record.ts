import { createHash, randomBytes } from "node:crypto"

import { z } from "zod"

import type { AuthContext } from "../access/auth/index.js"
import type { DeveloperApiLimits } from "../developer-api/config.js"
import type { Engine } from "../engine.js"
import { EngineError } from "../engine-error.js"
import { renderTaskFile, taskFilePath, type ResolvedFile } from "../experience/task-file.js"
import {
  OUTCOME_STATUSES, parseTraceSteps, TRACE_CALL_KINDS, type ParsedTrace, type TaskTrace, type TraceCall,
} from "../experience/trace-steps.js"
import { parsePath, type ParsedPath } from "../paths/normalize.js"
import { readNodePaths, resolvePath } from "../paths/resolve.js"
import { readWriteRoot } from "../paths/store.js"
import { redactContentSecrets } from "./content-secrets.js"
import { OccurredAtSchema } from "./entry-attributes.js"
import { fileBytesDigest, isProposal, putFile, type FileCommit } from "./file-write.js"
import { readDeveloperEntry } from "./resources/developer-entry.js"
import { requireVisibleSpace } from "./resources/developer-space-routes.js"

/**
 * `POST /v2/spaces/{space_id}/tasks` (experience layer, phase 0): a task record from an agent's structured trace.
 *
 * Allow-list, enforced by strict schemas (an unknown field anywhere is 422): the prompt, the start and end time, the
 * client's name, each tool call's tool name, kind, success, and a command (runs) or a project-relative path (reads,
 * edits, searches) with a run's exit code, the verify command with its exit code, an optional self-reported outcome,
 * `task_kind`, `tags` and where the project sits in the Space. No file contents, tool output, session ids or absolute
 * paths: paths must be relative and the schema has nowhere to put the rest.
 *
 * Every string is passed through `redactContentSecrets` before anything is derived from it, whatever the Space's own
 * setting. The record is then written with `putFile`, the command of
 * `PUT files`: write authority, Space lock, idempotency ledger, write root, quotas, charging and processing are those of
 * a file write. The file is excluded from memory distillation: task files are agent-authored and their lessons take
 * another path.
 *
 * Where the record goes: `/.mirabase/tasks/<yyyy-mm>/<task_id>.md` for a caller without
 * roots, and `<root>/.mirabase/tasks/<yyyy-mm>/<task_id>.md` for a member confined to a directory, see
 * `taskRecordDirectory`. Keys with a metadata scope are not on this route's allow-list and stay 403.
 */

export const MAX_TRACE_CALLS = 500
export const MAX_PROMPT_CHARS = 4_000
export const MAX_COMMAND_CHARS = 1_000
/** Touched files resolved to Space versions per record; the rest are recorded without a version. */
export const MAX_RESOLVED_FILES = 64
/**
 * Bytes of one record file. The schema alone allows about 1 MB (500 calls of 1,000 characters, each written twice: in
 * the readable steps and in the structured block), and every record is parsed, chunked, indexed and charged like any
 * file. 256 KiB holds 500 runs with commands of about 150 characters, or about 120 at the full 1,000; a larger trace is
 * refused whole (413) rather than cut, because a record with steps missing would describe a path that did not work.
 */
export const MAX_TASK_RECORD_BYTES = 262_144

/** 9999-12-31T23:59:59.999Z, the last instant whose UTC year has four digits. */
const LAST_INSTANT = 253_402_300_799_999

// A control character other than tab: a path or a name never needs one.
const CONTROL = /[\u0000-\u0008\u000a-\u001f\u007f]/u

const RelativePathSchema = z.string().min(1).max(1024)
  .refine((path) => !CONTROL.test(path), "path cannot contain control characters")
  .refine((path) => !path.startsWith("/") && !path.startsWith("~") && !/^[A-Za-z]:/u.test(path) && !path.includes("\\"), "path must be relative to the project root")
  .refine((path) => !path.split("/").includes(".."), "path cannot leave the project root")

const CommandSchema = z.string().min(1).max(MAX_COMMAND_CHARS)
const ExitCodeSchema = z.int().min(0).max(255)

const TraceCallSchema = z.object({
  tool: z.string().regex(/^[A-Za-z0-9_.:-]{1,64}$/u, "tool is 1 to 64 letters, digits, `_`, `.`, `:` or `-`"),
  kind: z.enum(TRACE_CALL_KINDS),
  command: CommandSchema.optional(),
  path: RelativePathSchema.optional(),
  ok: z.boolean().optional(),
  exit_code: ExitCodeSchema.optional(),
}).strict().superRefine((call, context) => {
  if (call.kind === "run" && call.command === undefined) context.addIssue({ code: "custom", message: "a run needs command", path: ["command"] })
  if (call.kind !== "run" && call.command !== undefined) context.addIssue({ code: "custom", message: "only a run has command", path: ["command"] })
  if (call.kind !== "run" && call.exit_code !== undefined) context.addIssue({ code: "custom", message: "only a run has exit_code", path: ["exit_code"] })
  if ((call.kind === "run" || call.kind === "other") && call.path !== undefined) {
    context.addIssue({ code: "custom", message: "path is for read, edit and search calls", path: ["path"] })
  }
})

const NameSchema = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,31}$/u, "1 to 32 lowercase letters, digits, `.`, `_` or `-`")

export const TaskTraceRequestSchema = z.object({
  trace: z.object({
    prompt: z.string().min(1).max(MAX_PROMPT_CHARS),
    started_at: OccurredAtSchema,
    ended_at: OccurredAtSchema,
    client: NameSchema.optional(),
    tool_calls: z.array(TraceCallSchema).max(MAX_TRACE_CALLS),
    verify: z.object({ command: CommandSchema, exit_code: ExitCodeSchema }).strict().optional(),
    outcome: z.object({
      status: z.enum(OUTCOME_STATUSES),
      verified_by: z.enum(["human", "agent_self", "none"]),
    }).strict().optional(),
  }).strict().refine((trace) => Date.parse(trace.ended_at) >= Date.parse(trace.started_at), {
    message: "ended_at is not before started_at", path: ["ended_at"],
  }).refine((trace) => Date.parse(trace.started_at) >= 0 && Date.parse(trace.ended_at) <= LAST_INSTANT, {
    // The record's directory is the end's month in UTC, `yyyy-mm`: an offset must not carry it past a four-digit year.
    message: "started_at and ended_at are between 1970 and 9999 in UTC", path: ["ended_at"],
  }),
  task_kind: NameSchema.optional(),
  tags: z.array(NameSchema).max(10).optional(),
  /** Where the project's root is in the Space; touched paths are resolved under it. Default `/`. */
  project_root: z.string().min(1).max(1024).optional(),
}).strict()

export type TaskTraceRequest = z.infer<typeof TaskTraceRequestSchema>

export type TaskRecordReceipt = {
  readonly task_id: string
  readonly path: string
  readonly write: FileCommit
  readonly steps: number
  readonly dead_ends_removed: number
  readonly files_touched: number
  readonly files_resolved: number
  readonly secrets_redacted: number
  readonly outcome: ParsedTrace["outcome"]
}

/** Keys sorted at every level, so the digest of a request does not depend on the order its fields were sent in. */
function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value).filter(([, item]) => item !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`).join(",")}}`
  }
  return JSON.stringify(value)
}

/**
 * Derived from the idempotency key when there is one, so a retry targets the same path and replays from the ledger;
 * random otherwise.
 */
export function taskIdFor(auth: AuthContext, spaceId: string, idempotencyKey: string | undefined): string {
  const bytes = idempotencyKey === undefined
    ? randomBytes(12).toString("hex")
    : createHash("sha256").update(`${auth.tenant_id}\n${auth.principal_id}\n${spaceId}\n${idempotencyKey}`, "utf8").digest("hex").slice(0, 24)
  return `task_${bytes}`
}

type Redacted = { readonly trace: TaskTrace & { readonly started_at: string; readonly ended_at: string }; readonly redactions: number }

function redactTrace(request: TaskTraceRequest): Redacted {
  let redactions = 0
  const clean = (text: string): string => {
    const result = redactContentSecrets(text)
    redactions += result.redacted
    return result.text
  }
  const calls: TraceCall[] = request.trace.tool_calls.map((call) => ({
    tool: call.tool,
    kind: call.kind,
    ok: call.ok ?? true,
    ...(call.command === undefined ? {} : { command: clean(call.command) }),
    ...(call.path === undefined ? {} : { path: clean(call.path) }),
    ...(call.exit_code === undefined ? {} : { exit_code: call.exit_code }),
  }))
  const { verify, outcome } = request.trace
  return {
    trace: {
      prompt: clean(request.trace.prompt),
      started_at: new Date(request.trace.started_at).toISOString(),
      ended_at: new Date(request.trace.ended_at).toISOString(),
      tool_calls: calls,
      ...(verify === undefined ? {} : { verify: { command: clean(verify.command), exit_code: verify.exit_code } }),
      ...(outcome === undefined ? {} : { outcome }),
    },
    redactions,
  }
}

function projectRoot(raw: string | undefined): ParsedPath {
  const root = parsePath(raw ?? "/", "project_root")
  if (root.keys[0] === ".mirabase") throw new EngineError("validation_error", 422, "project_root cannot be under /.mirabase/", "project_root")
  return root
}

/** `root` + `relative`, or undefined when the joined path is not a valid Space path. */
function spacePathOf(root: ParsedPath, relative: string): ParsedPath | undefined {
  try {
    return parsePath(`${root.display === "/" ? "" : root.display}/${relative}`)
  } catch {
    return undefined
  }
}

/**
 * Touched project files as Space file versions, read as the caller: a file the caller cannot read (outside a read root,
 * a metadata scope, another Agent's private memory) is recorded with its path only, the same as a missing one, so the
 * record never names a version its author could not see.
 */
async function resolveFiles(engine: Engine, auth: AuthContext, spaceId: string, root: ParsedPath, parsed: ParsedTrace): Promise<readonly ResolvedFile[]> {
  const resolved: ResolvedFile[] = []
  for (const [index, file] of parsed.files.entries()) {
    const spacePath = spacePathOf(root, file.path)
    const base = { path: file.path, roles: file.roles, space_path: spacePath?.display ?? `${root.display === "/" ? "" : root.display}/${file.path}` }
    if (spacePath === undefined || index >= MAX_RESOLVED_FILES || spacePath.keys[0] === ".mirabase") {
      resolved.push(base)
      continue
    }
    const node = await resolvePath(engine.db, { tenantId: auth.tenant_id, spaceId }, spacePath)
    const entry = node?.entry_id == null || node.entry_deleted ? undefined : await readDeveloperEntry(engine.db, auth, node.entry_id)
    resolved.push(entry?.latest_version_id == null ? base : { ...base, entry_id: entry.id, version_id: entry.latest_version_id })
  }
  return resolved
}

/**
 * The directory the caller's task records go under: the Space root for a caller without roots, and the caller's own
 * effective write root otherwise (`write_root`, or `read_root` when only that is set; `paths/read-root.ts`).
 *
 * This chooses a path and grants nothing. The record is still written by `putFile`, which reads the roots again under
 * the Space lock and refuses a path outside them, so:
 * - a member confined to `/team` writes `/team/.mirabase/tasks/…`, a path it could already `PUT` (`/.mirabase/` is
 *   reserved at the Space root only, so the nested directory is an ordinary one);
 * - a root that changes between this read and the write makes the write 403 `outside_write_root`, never a write
 *   somewhere the caller may not write;
 * - a member whose roots are disjoint (nothing writable) or whose root cannot be read gets the Space-root path here and
 *   the same 403 from `putFile`.
 * Reading follows from the path: the author reads its record back, other members see it only if their read root covers
 * it, and the owner and unrestricted members see all of them.
 */
async function taskRecordDirectory(engine: Engine, auth: AuthContext, spaceId: string): Promise<string | undefined> {
  const root = await readWriteRoot(engine.db, { tenantId: auth.tenant_id, spaceId }, auth.principal_id)
  // `""` stands for "nothing is writable" and matches no node.
  if (root === undefined || root === "") return undefined
  return (await readNodePaths(engine.db, auth.tenant_id, [root])).get(root)
}

function evidenceOf(trace: TaskTrace): string | undefined {
  if (trace.verify === undefined) return undefined
  const text = `${trace.verify.command}: exit ${String(trace.verify.exit_code)}`
  return [...text].length <= 300 ? text : `${[...text].slice(0, 299).join("")}…`
}

export async function recordTaskTrace(
  engine: Engine,
  auth: AuthContext,
  limits: DeveloperApiLimits,
  command: { readonly spaceId: string; readonly request: TaskTraceRequest; readonly idempotencyKey: string | undefined },
): Promise<TaskRecordReceipt> {
  const { spaceId, request, idempotencyKey } = command
  const root = projectRoot(request.project_root)
  await requireVisibleSpace(engine, auth, spaceId)
  const { trace, redactions } = redactTrace(request)
  const parsed = parseTraceSteps(trace)
  const files = await resolveFiles(engine, auth, spaceId, root, parsed)
  const taskId = taskIdFor(auth, spaceId, idempotencyKey)
  const path = taskFilePath(taskId, trace.ended_at, await taskRecordDirectory(engine, auth, spaceId))
  const evidence = evidenceOf(trace)
  const text = renderTaskFile({
    id: taskId, author: auth.principal_id, client: request.trace.client, task_kind: request.task_kind, tags: request.tags ?? [],
    started_at: trace.started_at, ended_at: trace.ended_at, prompt: trace.prompt, verify: trace.verify,
    outcome: { ...parsed.outcome, ...(evidence === undefined ? {} : { evidence }) },
    files, tool_calls: trace.tool_calls.length, parsed,
  })
  const bytes = new TextEncoder().encode(text)
  if (bytes.byteLength > MAX_TASK_RECORD_BYTES) {
    throw new EngineError(
      "payload_too_large", 413,
      `the task record would be ${String(bytes.byteLength)} bytes; the limit is ${String(MAX_TASK_RECORD_BYTES)}: send fewer or shorter tool calls`, "trace",
    )
  }
  const write = await putFile(engine, auth, limits, {
    spaceId, path: parsePath(path), field: "trace", preconditions: { ifNoneMatch: true },
    bytes, mediaType: "text/markdown", sha256: fileBytesDigest(bytes),
    attributes: { memoryExclude: true, occurredAt: trace.ended_at },
    ledger: {
      key: idempotencyKey, operation: "v2:tasks:create",
      input: { space_id: spaceId, task_id: taskId, request: createHash("sha256").update(stableJson(request), "utf8").digest("hex") },
    },
  })
  return {
    // The path the record is at: on an idempotent replay it is the one written the first time, whatever the caller's
    // root is now.
    task_id: taskId, path: isProposal(write) ? path : write.entry.file?.path ?? path, write,
    steps: parsed.steps.length, dead_ends_removed: parsed.removed.length,
    files_touched: files.length, files_resolved: files.filter((file) => file.version_id !== undefined).length,
    secrets_redacted: redactions, outcome: parsed.outcome,
  }
}
