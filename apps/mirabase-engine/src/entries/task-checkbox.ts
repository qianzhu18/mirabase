import type { Queryable } from "@mirabase/database"
import MarkdownIt from "markdown-it"
import type { Engine } from "../engine.js"
import type { VersionWriteMetadata } from "./entry-create.js"
import type { DurableUpdateRequest } from "./entries.js"
import type { EntryRow } from "./entry-state.js"
import { captureOriginOf, readCaptureBytes } from "./capture-origin.js"
import { EngineError } from "../engine-error.js"

export const TASK_CHECKBOX_MAX_LINES = 20
const markdown = new MarkdownIt("commonmark")

/**
 * Only a task marker in the first paragraph of a list item counts. The Markdown parser tells apart code, HTML blocks
 * and nested containers.
 */
function taskLines(content: string): ReadonlySet<number> {
  const lines = new Set<number>()
  const tokens = markdown.parse(content, {})
  for (let i = 0; i < tokens.length; i++) {
    const item = tokens[i]!, paragraph = tokens[i + 1], inline = tokens[i + 2]
    if (item.type === "list_item_open" && item.map !== null
      && paragraph?.type === "paragraph_open" && inline?.type === "inline"
      && inline.map?.[0] === item.map[0] && /^\[[ xX]\](?:\s|$)/.test(inline.content)) {
      lines.add(item.map[0])
    }
  }
  return lines
}

function isOwnerNote(entry: EntryRow): boolean {
  return entry.owner_actor === "user" && entry.memory_kind === null && entry.memory_scope === null
    && ["note", "user_note"].includes(entry.source_type) && entry.canonical_url === null
}

/** Compares raw text only: no trim, no newline normalization, no normalized content hash. */
export function checkboxOnly(before: string, after: string): boolean {
  // The parser treats a bare CR as a line break, so LF line numbers of the raw text cannot be used. Such input falls
  // back to a proposal.
  if (before.length !== after.length || /\r(?!\n)/.test(before)) return false
  const oldLines = before.split("\n"), newLines = after.split("\n")
  if (oldLines.length !== newLines.length) return false
  const tasks = taskLines(before)
  let changed = 0
  for (let i = 0; i < oldLines.length; i++) {
    const oldLine = oldLines[i]!, newLine = newLines[i]!
    if (oldLine === newLine) continue
    if (!tasks.has(i)) return false
    const task = /^([\t ]*[-*][\t ]+\[)([ xX])(\](?:[\t ]|\r?$))/.exec(oldLine)
    if (task === null) return false
    const offset = task[1]!.length, from = task[2]!, to = newLine[offset]
    if (!(from === " " ? to === "x" || to === "X" : to === " ")
      || oldLine.slice(0, offset) !== newLine.slice(0, offset)
      || oldLine.slice(offset + 1) !== newLine.slice(offset + 1)) return false
    if (++changed > TASK_CHECKBOX_MAX_LINES) return false
  }
  return changed > 0
}

/**
 * The caller already holds the write authorization lock of the current Space and entry. The exception covers only the
 * owner's ordinary notes.
 */
export async function isTaskCheckboxUpdate(db: Queryable, engine: Engine, entry: EntryRow,
  request: DurableUpdateRequest, metadata?: VersionWriteMetadata): Promise<boolean> {
  if (!isOwnerNote(entry)
    || request.input?.kind !== "content" || metadata?.sources !== undefined
    || (request.source?.source_type !== undefined && request.source.source_type !== entry.source_type)
    || (request.source?.external_id !== undefined && request.source.external_id !== entry.external_id)
    || (request.source?.canonical_url !== undefined && request.source.canonical_url !== entry.canonical_url)) return false
  const base = (await db.query<{
    kind: string; l0_path: string | null; object_ref: string | null; title: string | null
  }>(`SELECT c.kind, c.l0_path, c.object_ref, c.provenance ->> 'title' AS title
    FROM versions v JOIN captures c ON c.version_id = v.id
    WHERE v.entry_id = $1 AND v.id = $2 AND v.index_state = 'indexed'`,
    [entry.id, request.base_version_id])).rows[0]
  if (base?.kind !== "content" || metadata?.title !== (base.title ?? undefined)) return false
  const bytes = await readCaptureBytes(engine, engine.tenant, captureOriginOf(base), 8_000_000)
  return checkboxOnly(Buffer.from(bytes).toString("utf8"), request.input.content)
}

/**
 * Call only after authorizing, locking the entry and checking the current base. The description field is editable and
 * must not serve as proof of authorization.
 */
export async function assertTaskCheckboxRevert(db: Queryable, entry: EntryRow, grantId: string,
  baseVersionId: string, targetVersionId: string): Promise<void> {
  const ownTick = isOwnerNote(entry) && (await db.query(`SELECT 1 FROM versions v
    JOIN captures c ON c.version_id = v.id
    WHERE v.entry_id = $1 AND v.id = $2 AND v.actor_kind = 'agent' AND v.actor_ref = $3
      AND v.index_state = 'indexed' AND v.restored_from IS NULL
      AND v.parent_version_ids = ARRAY[$4]::text[] AND c.provenance->'checkbox_only' = 'true'::jsonb`,
  [entry.id, baseVersionId, grantId, targetVersionId])).rows.length === 1
  if (!ownTick) throw new EngineError("forbidden", 403, "An Agent can only undo its own current checkbox update to its direct parent")
}
