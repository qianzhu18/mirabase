import { createHash } from "node:crypto"

import { EngineError } from "../engine-error.js"

/**
 * Text rules for paths. Pure functions; golden vectors are in `normalize.test.ts`.
 *
 * Comparison uses `name_key`; display uses the name the caller wrote. Writes and queries normalize with the same
 * function, so `/Docs/A.md`, `/docs/a.md` and the full-width spelling reach the same node.
 *
 * `name_key` is stored: if the result changes here, existing nodes can no longer be found. A newer Unicode version in
 * Node only changes case pairs of newly assigned characters, which the golden vectors cannot catch; this is accepted.
 */

export const MAX_PATH_DEPTH = 64
export const MAX_PATH_BYTES = 4096
export const MAX_NAME_BYTES = 255
/** Fits a btree entry and a pagination cursor (see the header of migration 0090). */
export const MAX_NAME_KEY_BYTES = 765

/**
 * First segment of the system prefix. Comparison uses `name_key`, so case and full-width spellings cannot bypass it.
 */
export const SYSTEM_ROOT_KEY = ".mirabase"
export const SKILLS_KEY = "skills"
export const TASKS_KEY = "tasks"
/** Entry file of a skill. Only this name is indexed; other files in the directory are not. */
export const SKILL_FILE_KEY = "skill.md"

export type ParsedPath = {
  readonly display: string
  readonly names: readonly string[]
  readonly keys: readonly string[]
}

export const ROOT_PATH: ParsedPath = Object.freeze({ display: "/", names: Object.freeze([]), keys: Object.freeze([]) })

/**
 * Control characters, line and paragraph separators, backslash (a separator for Windows clients) and bidirectional
 * controls (which can display `exe.fdp` as `pdf.exe`).
 */
const FORBIDDEN = /[\p{Cc}\p{Zl}\p{Zp}\\‪-‮⁦-⁩]/u
/**
 * Default-ignorable characters are invisible; left in the key they would allow two files that look identical. This
 * includes the emoji ZWJ and variation selectors.
 */
const INVISIBLE = /\p{Default_Ignorable_Code_Point}/gu

function byteLength(value: string): number {
  return Buffer.byteLength(value, "utf8")
}

/**
 * Full Unicode case folding. JS has no casefold: `toLowerCase` does not fold ß and treats final ς by context.
 * Uppercasing then lowercasing per code point removes the context. ı is the exception: it has no mapping in
 * CaseFolding.txt, and uppercasing would merge it into i. The equivalence classes match Python `str.casefold` on every
 * assigned code point.
 */
function caseFold(value: string): string {
  let folded = ""
  for (const codePoint of value) folded += codePoint === "ı" ? codePoint : codePoint.toUpperCase().toLowerCase()
  return folded
}

/**
 * Folding takes two rounds to become stable: a folded character can have a compatibility decomposition again (Unicode
 * D145 also defines two rounds).
 */
export function nameKey(name: string): string {
  const once = caseFold(name.normalize("NFKC")).normalize("NFKC")
  return caseFold(once).normalize("NFKC").replace(INVISIBLE, "")
}

function invalidPath(field: string, message: string): EngineError {
  return new EngineError("invalid_path", 422, message, field)
}

function pathTooLong(field: string, message: string): EngineError {
  return new EngineError("path_too_long", 422, message, field)
}

function parseName(name: string, field: string): string {
  if (name === "") throw invalidPath(field, "path has an empty segment; use a single / and no trailing /")
  if (byteLength(name) > MAX_NAME_BYTES) throw pathTooLong(field, `a name is limited to ${MAX_NAME_BYTES} bytes`)
  if (FORBIDDEN.test(name)) throw invalidPath(field, "name contains a character that paths do not allow")
  // Validates the shape after NFKC: `․․` (U+2024) normalizes to `..`, and `℀` contains a `/`.
  const compatible = name.normalize("NFKC")
  if (compatible === "." || compatible === ".." || compatible.includes("/") || FORBIDDEN.test(compatible)) {
    // Names the segment. `.`/`..` are shown as such; other names are quoted after
    // NFKC, which is what was refused, and capped so the message stays short.
    const shown = compatible === "." || compatible === ".." ? compatible : JSON.stringify(compatible.slice(0, 64))
    throw invalidPath(field, compatible === "." || compatible === ".."
      ? `"${shown}" is not allowed as a path segment: paths are absolute and have no relative segments`
      : `the name ${shown} is not allowed in a path: it contains "/" or a forbidden character once normalized`)
  }
  if (compatible !== compatible.trim()) throw invalidPath(field, "name cannot start or end with whitespace")
  const key = nameKey(name)
  if (key === "") throw invalidPath(field, "name has no visible characters")
  if (byteLength(key) > MAX_NAME_KEY_BYTES) throw pathTooLong(field, "name expands past the limit when normalized")
  return key
}

/**
 * Parses a path. `field` becomes the `field` of the error and names the caller's field. The message carries no path:
 * paths are user content and errors are logged.
 */
export function parsePath(raw: string, field = "path"): ParsedPath {
  if (!raw.startsWith("/")) throw invalidPath(field, "path must start with /")
  if (raw === "/") return ROOT_PATH
  if (!raw.isWellFormed()) throw invalidPath(field, "path is not valid Unicode")
  if (byteLength(raw) > MAX_PATH_BYTES) throw pathTooLong(field, `a path is limited to ${MAX_PATH_BYTES} bytes`)
  const names = raw.slice(1).split("/")
  if (names.length > MAX_PATH_DEPTH) throw pathTooLong(field, `a path is limited to ${MAX_PATH_DEPTH} levels`)
  return { display: raw, names, keys: names.map((name) => parseName(name, field)) }
}

/**
 * `/.mirabase/skills/<name>/...` belongs to the user; the `skills` level itself and the other system prefixes do not.
 */
export function isSkillPath(path: ParsedPath): boolean {
  return path.keys[0] === SYSTEM_ROOT_KEY && path.keys[1] === SKILLS_KEY && path.keys.length >= 3
}

/**
 * `/.mirabase/tasks/<…>/…`: task records of the experience layer. User-writable only where the deployment switch is on
 * (`targetPath`'s `taskFiles`); the `tasks` level itself never is.
 */
export function isTaskPath(path: ParsedPath): boolean {
  return path.keys[0] === SYSTEM_ROOT_KEY && path.keys[1] === TASKS_KEY && path.keys.length >= 3
}

/**
 * The month directory and the file name of a task record, as patterns that read the same in JavaScript and in
 * PostgreSQL's regular expressions: `paths/task-records-sql.ts` puts these very strings into SQL, so the two halves of
 * the task-record rule cannot drift apart.
 */
export const TASK_MONTH_PATTERN = "^[0-9]{4}-(0[1-9]|1[0-2])$"
/** `task_` and 24 lowercase hex digits, the ids `cloud-api/task-record.ts` gives (`taskIdFor`). */
export const TASK_FILE_PATTERN = "^task_[0-9a-f]{24}[.]md$"
const TASK_MONTH_KEY = new RegExp(TASK_MONTH_PATTERN, "u")
const TASK_FILE_KEY = new RegExp(TASK_FILE_PATTERN, "u")

/**
 * Whether normalized segments end in the layout of a task record: `.mirabase/tasks/<yyyy-mm>/task_<24 hex>.md`, at the
 * Space root or under any directory (a member with a write root or a read root records tasks at
 * `<root>/.mirabase/tasks/<yyyy-mm>/<task_id>.md`, `cloud-api/task-record.ts`; `/.mirabase/` is reserved at the Space
 * root only, so that nested path is an ordinary one). The file sits directly in the month directory: anything deeper, a
 * month that is not one, or another file name does not match, so a directory synced or moved below a
 * `.mirabase/tasks/` is not taken for task records (review 1201 m3).
 *
 * The layout alone does not make a task record: the writer also checks the front matter (`mirabase: task/1`) and the
 * readers the entry's `memory_exclude` (`file-write.ts`, `paths/resolve.ts`). It only classifies and grants nothing. A
 * segment that is null (an ancestor that could not be read) matches nothing.
 */
export function isTaskRecordLayout(keys: readonly (string | null)[]): boolean {
  const at = keys.length - 4
  return at >= 0 && keys[at] === SYSTEM_ROOT_KEY && keys[at + 1] === TASKS_KEY
    && TASK_MONTH_KEY.test(keys[at + 2] ?? "") && TASK_FILE_KEY.test(keys[at + 3] ?? "")
}

/**
 * The one rule for "this file is a task record", read the same way by every derived view: the context
 * pack (`paths/resolve.ts`), and in SQL (`entryIsTaskRecordSql`) the knowledge map, its items, tables and topics. A
 * record has the record's layout (`isTaskRecordLayout`) and its entry is excluded from distillation, which a file at
 * that layout gets when its bytes declare `mirabase: task/1` (`file-write.ts`). The same exclusion is what keeps it out
 * of distillation, so nothing distills a record and every view agrees on what one is. An ordinary file synced or moved
 * into a task directory keeps its own setting and stays knowledge everywhere; a record whose writer asked for
 * `memory_exclude=false` is knowledge everywhere too.
 */
export function isTaskRecord(keys: readonly (string | null)[], memoryExclude: boolean | null | undefined): boolean {
  return memoryExclude === true && isTaskRecordLayout(keys)
}

export function isReservedPath(path: ParsedPath): boolean {
  return path.keys[0] === SYSTEM_ROOT_KEY && !isSkillPath(path)
}

/**
 * A read-only virtual view, not a node: it is absent from `tree`, reads go through `resources/memory-file.ts` and every
 * write returns 405.
 */
export const MEMORY_FILE_PATH = "/.mirabase/memory/MEMORY.md"

const MEMORY_FILE_KEY = parsePath(MEMORY_FILE_PATH).keys.join("/")

export function isMemoryFile(path: ParsedPath): boolean {
  return path.keys.join("/") === MEMORY_FILE_KEY
}

/**
 * Memories of the last 7 days. A virtual view only when dreaming is enabled; otherwise an ordinary reserved path under
 * `/.mirabase/`. The caller decides by the switch; this module only matches the path.
 */
export const RECENT_FILE_PATH = "/.mirabase/memory/RECENT.md"

const RECENT_FILE_KEY = parsePath(RECENT_FILE_PATH).keys.join("/")

export function isRecentFile(path: ParsedPath): boolean {
  return path.keys.join("/") === RECENT_FILE_KEY
}

/**
 * Tombstones are looked up by this digest because a path does not fit a btree entry. Segments are joined with `/`,
 * which cannot occur in a name.
 */
export function pathDigest(path: ParsedPath): string {
  return createHash("sha256").update(path.keys.join("/"), "utf8").digest("hex")
}

export function parentPath(path: ParsedPath): ParsedPath {
  const names = path.names.slice(0, -1)
  return { display: `/${names.join("/")}`, names, keys: path.keys.slice(0, -1) }
}

export function isSameOrInside(path: ParsedPath, ancestor: ParsedPath): boolean {
  return ancestor.keys.every((key, index) => path.keys[index] === key)
}

export function pathBytes(path: string): number {
  return byteLength(path)
}
