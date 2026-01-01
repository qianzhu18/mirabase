/**
 * Trace → steps: how an agent got a task done, as an ordered list of steps with pre- and postconditions. Deterministic
 * and model-free: the same trace gives the
 * same steps, byte for byte once serialized, so a task record can be rebuilt, diffed and tested.
 *
 * The input holds only what a client may send (`cloud-api/task-record.ts` enforces the allow-list): the prompt, the tool
 * calls in order with their kind, a command for runs or a project-relative path for reads, edits and searches, whether
 * each call succeeded, and the verify command with its exit code. Never file contents or tool output.
 *
 * Three rules remove dead ends; everything else is kept in its original order:
 *
 * 1. `failed`: a call that did not succeed, except the verify run itself. The failure was a branch the agent left.
 * 2. `reverted` / `revert`: edits to a file that a later command reverted (`git checkout -- <path>`, `git restore
 *    <path>`, `rm <path>`), since the last revert of that file. A directory (or `.`) as the target covers the files under
 *    it: `rm` removes them all; git restores tracked files, so only edits of files the trace read before editing (they
 *    existed before the task) count, and a file the trace created stays written. The revert itself goes too when it did
 *    nothing else: every part of the command is such a revert, each target is a file whose edits it undid, and it is not
 *    the verify run. An `rm` of a file the trace read before editing removed a file that existed before the task, so it
 *    is kept as a step; so is a command that reverts and then does something else (`rm tmp.txt && npm test`).
 * 3. `repeated`: a successful run whose exact command runs again later and succeeds. The last occurrence is the one on
 *    the verified path.
 *
 * And one rule trims the tail: reads and searches after the verify run (`after_verify`) do not lead to the result. Edits
 * and runs after it are kept and marked, because the verify does not cover them.
 *
 * Kept calls are grouped: consecutive reads and searches into one `inspect` step, consecutive edits into one `edit`
 * step, other tools into one `other` step; each run is its own step, and the verify run is the `verify` step. When the
 * verify command was not among the calls, a `verify` step is appended.
 */

export const TRACE_CALL_KINDS = ["read", "edit", "run", "search", "other"] as const
export type TraceCallKind = (typeof TRACE_CALL_KINDS)[number]

export type TraceCall = {
  readonly tool: string
  readonly kind: TraceCallKind
  /** `run` only. */
  readonly command?: string | undefined
  /** `read`, `edit`, `search`: relative to the project root. */
  readonly path?: string | undefined
  /** False when the call failed; absent means it succeeded. */
  readonly ok?: boolean | undefined
  /** `run` only, when known. */
  readonly exit_code?: number | undefined
}

export const OUTCOME_STATUSES = ["succeeded", "failed", "partial", "abandoned", "unknown"] as const
export type OutcomeStatus = (typeof OUTCOME_STATUSES)[number]
/** `test` is set only from a verify run; a caller can state `agent_self`, `human` or `none`. */
export const VERIFIED_BY = ["test", "human", "agent_self", "none"] as const
export type VerifiedBy = (typeof VERIFIED_BY)[number]

export type TaskTrace = {
  readonly prompt: string
  readonly tool_calls: readonly TraceCall[]
  readonly verify?: { readonly command: string; readonly exit_code: number } | undefined
  /** The caller's own judgement, used only when there is no verify run. */
  readonly outcome?: { readonly status: OutcomeStatus; readonly verified_by: Exclude<VerifiedBy, "test"> } | undefined
}

export type StepCondition =
  | { readonly type: "file_present"; readonly path: string }
  | { readonly type: "file_written"; readonly path: string }
  | { readonly type: "files_written"; readonly paths: readonly string[] }
  | { readonly type: "exit_code"; readonly value: number }

export type StepAction = "inspect" | "edit" | "run" | "verify" | "other"

export type TaskStep = {
  readonly index: number
  readonly action: StepAction
  readonly tools: readonly string[]
  readonly files?: readonly string[]
  readonly searches?: number
  readonly command?: string
  readonly exit_code?: number
  readonly pre: readonly StepCondition[]
  readonly post: readonly StepCondition[]
  /** Present on edits and runs after the verify run: the verify did not cover them. */
  readonly after_verify?: true
  /** Indexes (0-based) of the trace calls this step is made of. */
  readonly calls: readonly number[]
}

export type DeadEndReason = "failed" | "reverted" | "revert" | "repeated" | "after_verify"

export type RemovedCall = { readonly call: number; readonly tool: string; readonly reason: DeadEndReason }

export type TouchedFile = { readonly path: string; readonly roles: readonly ("read" | "edit")[] }

export type TaskOutcome = { readonly status: OutcomeStatus; readonly verified_by: VerifiedBy }

export type ParsedTrace = {
  readonly steps: readonly TaskStep[]
  readonly removed: readonly RemovedCall[]
  /** Files on the kept path, in order of first touch. */
  readonly files: readonly TouchedFile[]
  readonly outcome: TaskOutcome
}

/** Whitespace runs become one space; the result is what commands are compared by. */
export function normalizeCommand(command: string): string {
  return command.trim().replace(/\s+/gu, " ")
}

/** `./a//b/` → `a/b`. Paths reaching this module are already validated as relative and without `..`. */
export function normalizeTracePath(path: string): string {
  return path.split("/").filter((segment) => segment !== "" && segment !== ".").join("/")
}

/**
 * The simple commands of a command line, each as its words with the quotes removed, or undefined when the line holds
 * something this reader does not follow: a here-document or here-string (its body is text, not commands), a subshell
 * or a command substitution (`(…)`, `$(…)`, backticks), or a quote that never closes.
 *
 * A command ends at `&&`, `||`, `;`, `|`, `&` and at a line break; a backslash before a line break joins the two lines.
 * Inside quotes none of these ends anything, so `echo "a; rm b"` is one command with two words. A `#` at the start of
 * a word begins a comment that runs to the end of the line. Redirections (`2>/dev/null`, `> out.log`, `2>&1`) are not
 * words of the command.
 */
export function simpleCommands(command: string): string[][] | undefined {
  const commands: string[][] = []
  let words: string[] = []
  let word: string | undefined
  let quote: "'" | "\"" | undefined
  const endWord = (): void => {
    if (word !== undefined) words.push(word)
    word = undefined
  }
  const endCommand = (): void => {
    endWord()
    const kept = withoutRedirections(words)
    if (kept.length > 0) commands.push(kept)
    words = []
  }
  for (let at = 0; at < command.length; at += 1) {
    const char = command[at] ?? ""
    const next = command[at + 1]
    if (quote === "'") {
      if (char === "'") quote = undefined
      else word = `${word ?? ""}${char}`
    } else if (quote === "\"") {
      if (char === "\"") quote = undefined
      else if (char === "`" || (char === "$" && next === "(")) return undefined
      else if (char === "\\" && next !== undefined && "\"\\$`\n".includes(next)) {
        if (next !== "\n") word = `${word ?? ""}${next}`
        at += 1
      } else word = `${word ?? ""}${char}`
    } else if (char === "\\") {
      // The escaped character is a plain one; an escaped line break is no character at all.
      if (next !== undefined && next !== "\n") word = `${word ?? ""}${next}`
      at += 1
    } else if (char === "'" || char === "\"") {
      quote = char
      word ??= ""
    } else if (char === "(" || char === ")" || char === "`" || (char === "<" && next === "<")) {
      return undefined
    } else if (char === " " || char === "\t" || char === "\r") {
      endWord()
    } else if (char === "#" && word === undefined) {
      const lineEnd = command.indexOf("\n", at)
      at = lineEnd < 0 ? command.length : lineEnd - 1
    } else if (char === "&" && (command[at - 1] === ">" || command[at - 1] === "<" || next === ">")) {
      // `2>&1`, `<&3`, `&>out`: part of a redirection, not the end of a command.
      word = `${word ?? ""}${char}`
    } else if (char === "|" && command[at - 1] === ">") {
      word = `${word ?? ""}${char}`
    } else if (char === "\n" || char === ";" || char === "&" || char === "|") {
      endCommand()
    } else {
      word = `${word ?? ""}${char}`
    }
  }
  if (quote !== undefined) return undefined
  endCommand()
  return commands
}

// `>`, `2>>`, `<`, `>|`, `&>` standing alone take the next word as their target; with the target attached
// (`2>/dev/null`, `>out.log`, `2>&1`) the word is the whole redirection.
const REDIRECTION_ALONE = /^(?:\d*(?:>>|>\||>|<)|&>>?)$/u
const REDIRECTION = /^(?:\d*[<>]|&>)/u

function withoutRedirections(words: readonly string[]): string[] {
  const kept: string[] = []
  for (let at = 0; at < words.length; at += 1) {
    const word = words[at] ?? ""
    if (REDIRECTION_ALONE.test(word)) at += 1
    else if (!REDIRECTION.test(word)) kept.push(word)
  }
  return kept
}

/** The whole project, as a revert target: `git restore .`, `rm -rf .`. */
export const WHOLE_PROJECT = "."

export type RevertTargets = {
  /** Paths `git checkout --` or `git restore` put back. A directory covers what is under it; `.` is the project. */
  readonly reverted: readonly string[]
  /** Paths `rm` removed. */
  readonly removed: readonly string[]
  /** True when every part of the command is one of the revert shapes: the command did nothing but revert. */
  readonly pure: boolean
}

/**
 * The files a command reverts or removes, per simple command of the line (`simpleCommands`). Only three unambiguous
 * shapes: `git checkout -- <paths>`, `git restore [flags] <paths>` (not `--source`, which restores another revision,
 * and not `--staged` alone, which leaves the file as edited), and `rm [flags] <paths>`. Globs, variables and paths
 * outside the project are not guessed. After a `cd` to anywhere but `.`, paths are no longer relative to the project,
 * so what follows names no target. A line `simpleCommands` does not follow names no target at all: text inside
 * quotes or a here-document that reads like `rm <path>` is not a command that ran.
 */
export function revertTargets(command: string): RevertTargets {
  const reverted: string[] = []
  const removed: string[] = []
  let pure = true
  let moved = false
  let any = false
  // An empty word (`rm ""`) names nothing; only `.` and `./` are the project itself.
  const clean = (paths: readonly string[]): string[] => paths.filter((path) => path !== "" && !/[*?[\]{}$`~]/u.test(path) && !path.startsWith("/"))
    .map((path) => (normalizeTracePath(path) === "" ? WHOLE_PROJECT : normalizeTracePath(path)))
  const commands = simpleCommands(command)
  if (commands === undefined) return { reverted, removed, pure: false }
  for (const tokens of commands) {
    if (tokens[0] === "cd" || tokens[0] === "pushd" || tokens[0] === "popd") {
      if (!(tokens[0] === "cd" && tokens.length === 2 && tokens[1] === ".")) moved = true
      continue
    }
    let targets: string[] | undefined
    let into = reverted
    if (tokens[0] === "git" && tokens[1] === "checkout") {
      const dashes = tokens.indexOf("--")
      if (dashes >= 2) targets = tokens.slice(dashes + 1)
    } else if (tokens[0] === "git" && tokens[1] === "restore") {
      const flags = tokens.slice(2).filter((token) => token.startsWith("-"))
      const otherRevision = flags.some((flag) => flag === "--source" || flag.startsWith("--source=") || flag === "-s")
      // `--staged` alone puts the index back and leaves the file as edited.
      const indexOnly = flags.some((flag) => flag === "--staged" || flag === "-S") && !flags.some((flag) => flag === "--worktree" || flag === "-W")
      if (!otherRevision && !indexOnly) targets = tokens.slice(2).filter((token) => !token.startsWith("-"))
    } else if (tokens[0] === "rm") {
      targets = tokens.slice(1).filter((token) => !token.startsWith("-"))
      into = removed
    }
    const named = targets === undefined || moved ? [] : clean(targets)
    // A part that is not a revert, or one whose targets could not all be read, did something this function cannot name.
    if (targets === undefined || moved || named.length !== targets.length || named.length === 0) pure = false
    into.push(...named)
    any ||= named.length > 0
  }
  return { reverted, removed, pure: pure && any }
}

type Mark = Map<number, DeadEndReason>

function markFailures(calls: readonly TraceCall[], verifyAt: number, marks: Mark): void {
  calls.forEach((call, index) => {
    if (call.ok === false && index !== verifyAt) marks.set(index, "failed")
  })
}

const under = (path: string, target: string): boolean => target === WHOLE_PROJECT || path.startsWith(`${target}/`)

function markReverts(calls: readonly TraceCall[], verifyAt: number, marks: Mark): void {
  // Edits of each path since its last revert, and whether the trace read the path before its first edit.
  const pending = new Map<string, number[]>()
  const readFirst = new Set<string>()
  const touched = new Set<string>()
  calls.forEach((call, index) => {
    if (marks.has(index)) return
    const path = call.path === undefined ? undefined : normalizeTracePath(call.path)
    if (call.kind === "read" && path !== undefined && !touched.has(path)) {
      readFirst.add(path)
      touched.add(path)
      return
    }
    if (call.kind === "edit" && path !== undefined) {
      touched.add(path)
      pending.set(path, [...(pending.get(path) ?? []), index])
      return
    }
    if (call.kind !== "run" || call.command === undefined) return
    const { reverted, removed, pure } = revertTargets(call.command)
    const targets = [...reverted.map((path) => ({ path, rm: false })), ...removed.map((path) => ({ path, rm: true }))]
    if (targets.length === 0) return
    let onlyUndid = pure && index !== verifyAt
    const undo = (path: string): void => {
      for (const edit of pending.get(path) ?? []) marks.set(edit, "reverted")
      pending.delete(path)
    }
    for (const { path, rm } of targets) {
      const edits = pending.get(path) ?? []
      undo(path)
      // The files under a directory target. `rm` takes them all; git restores tracked files only, and a file the trace
      // did not read before editing may be one it created, which git leaves alone.
      const inside = [...pending.keys()].filter((file) => under(file, path) && (rm || readFirst.has(file)))
      for (const file of inside) undo(file)
      // A revert of a path with no edit in this trace, an `rm` of a file that existed before the task, or a directory
      // (which may hold more than this trace wrote) is a real step.
      if (edits.length === 0 || (rm && readFirst.has(path))) onlyUndid = false
    }
    if (onlyUndid) marks.set(index, "revert")
  })
}

function markRepeats(calls: readonly TraceCall[], verifyAt: number, marks: Mark): void {
  const lastAt = new Map<string, number>()
  calls.forEach((call, index) => {
    if (call.kind === "run" && call.command !== undefined && call.ok !== false && !marks.has(index)) lastAt.set(normalizeCommand(call.command), index)
  })
  calls.forEach((call, index) => {
    if (call.kind !== "run" || call.command === undefined || call.ok === false || marks.has(index) || index === verifyAt) return
    const last = lastAt.get(normalizeCommand(call.command))
    if (last !== undefined && last > index) marks.set(index, "repeated")
  })
}

function markAfterVerify(calls: readonly TraceCall[], verifyAt: number, marks: Mark): void {
  if (verifyAt < 0) return
  calls.forEach((call, index) => {
    if (index > verifyAt && !marks.has(index) && (call.kind === "read" || call.kind === "search")) marks.set(index, "after_verify")
  })
}

const present = (path: string): StepCondition => ({ type: "file_present", path })
const writtenFile = (path: string): StepCondition => ({ type: "file_written", path })
const exitCodeIs = (value: number): StepCondition => ({ type: "exit_code", value })
const filesWritten = (paths: readonly string[]): StepCondition[] => paths.length === 0 ? [] : [{ type: "files_written", paths: [...paths] }]

function unique<T>(values: readonly T[]): T[] {
  return [...new Set(values)]
}

type Group = { readonly action: StepAction; readonly calls: number[] }

function groupOf(call: TraceCall, index: number, verifyAt: number): StepAction {
  if (index === verifyAt) return "verify"
  if (call.kind === "read" || call.kind === "search") return "inspect"
  if (call.kind === "edit") return "edit"
  if (call.kind === "run") return "run"
  return "other"
}

function groups(calls: readonly TraceCall[], kept: readonly number[], verifyAt: number): Group[] {
  const out: Group[] = []
  for (const index of kept) {
    const call = calls[index]
    if (call === undefined) continue
    const action = groupOf(call, index, verifyAt)
    const last = out.at(-1)
    const joins = last !== undefined && last.action === action && action !== "run" && action !== "verify"
      // A step either precedes the verify run or follows it, never both.
      && (verifyAt < 0 || (last.calls[0] ?? 0) > verifyAt === index > verifyAt)
    if (joins) last.calls.push(index)
    else out.push({ action, calls: [index] })
  }
  return out
}

function outcomeOf(trace: TaskTrace): TaskOutcome {
  if (trace.verify !== undefined) return { status: trace.verify.exit_code === 0 ? "succeeded" : "failed", verified_by: "test" }
  if (trace.outcome !== undefined) return { status: trace.outcome.status, verified_by: trace.outcome.verified_by }
  return { status: "unknown", verified_by: "none" }
}

/** The steps of a trace. Pure: no clock, no randomness, no I/O. */
export function parseTraceSteps(trace: TaskTrace): ParsedTrace {
  const calls = trace.tool_calls
  const verifyCommand = trace.verify === undefined ? undefined : normalizeCommand(trace.verify.command)
  let verifyAt = -1
  calls.forEach((call, index) => {
    if (call.kind === "run" && call.command !== undefined && verifyCommand !== undefined && normalizeCommand(call.command) === verifyCommand) verifyAt = index
  })
  const marks: Mark = new Map()
  markFailures(calls, verifyAt, marks)
  markReverts(calls, verifyAt, marks)
  markRepeats(calls, verifyAt, marks)
  markAfterVerify(calls, verifyAt, marks)
  const kept = calls.map((_call, index) => index).filter((index) => !marks.has(index))
  const steps: TaskStep[] = []
  const written: string[] = []
  const touched = new Map<string, Set<"read" | "edit">>()
  const touch = (path: string, role: "read" | "edit"): void => {
    const roles = touched.get(path) ?? new Set<"read" | "edit">()
    roles.add(role)
    touched.set(path, roles)
  }
  for (const group of groups(calls, kept, verifyAt)) {
    const members = group.calls.map((index) => calls[index]).filter((call): call is TraceCall => call !== undefined)
    const tools = unique(members.map((call) => call.tool))
    // A search's path is where it looked (often a directory), not a file it depended on.
    const paths = unique(members.flatMap((call) => call.path === undefined || call.kind === "search" ? [] : [normalizeTracePath(call.path)])
      .filter((path) => path !== ""))
    const afterVerify = verifyAt >= 0 && (group.calls[0] ?? 0) > verifyAt ? { after_verify: true as const } : {}
    const base = { index: steps.length + 1, action: group.action, tools, calls: group.calls }
    if (group.action === "inspect") {
      const searches = members.filter((call) => call.kind === "search").length
      for (const path of paths) touch(path, "read")
      steps.push({
        ...base, ...(paths.length === 0 ? {} : { files: paths }), ...(searches === 0 ? {} : { searches }),
        pre: paths.filter((path) => !written.includes(path)).map(present),
        post: [],
        ...afterVerify,
      })
    } else if (group.action === "edit") {
      const existing = paths.filter((path) => touched.get(path)?.has("read") === true && !written.includes(path))
      for (const path of paths) {
        touch(path, "edit")
        if (!written.includes(path)) written.push(path)
      }
      steps.push({
        ...base, files: paths,
        pre: existing.map(present),
        post: paths.map(writtenFile),
        ...afterVerify,
      })
    } else if (group.action === "run" || group.action === "verify") {
      const call = members[0]
      const command = normalizeCommand(call?.command ?? "")
      const exitCode = group.action === "verify" && trace.verify !== undefined ? trace.verify.exit_code : call?.exit_code ?? 0
      steps.push({
        ...base, command, exit_code: exitCode,
        pre: filesWritten(written),
        post: [exitCodeIs(exitCode)],
        ...afterVerify,
      })
    } else {
      steps.push({ ...base, pre: [], post: [], ...afterVerify })
    }
  }
  if (trace.verify !== undefined && verifyAt < 0) {
    steps.push({
      index: steps.length + 1, action: "verify", tools: [], command: normalizeCommand(trace.verify.command), exit_code: trace.verify.exit_code,
      pre: filesWritten(written),
      post: [exitCodeIs(trace.verify.exit_code)],
      calls: [],
    })
  }
  const removed = [...marks].sort(([a], [b]) => a - b).map(([call, reason]) => ({ call, tool: calls[call]?.tool ?? "", reason }))
  const files = [...touched].map(([path, roles]) => ({ path, roles: (["read", "edit"] as const).filter((role) => roles.has(role)) }))
  return { steps, removed, files, outcome: outcomeOf(trace) }
}
