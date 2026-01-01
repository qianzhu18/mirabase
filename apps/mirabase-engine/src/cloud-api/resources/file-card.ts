import type { TableCell, TableGrid } from "@mirabase/document-parsing"
import { answerMasksSecrets } from "../../memory/capability-switches.js"
import { maskedMemoryJson } from "../evidence-masking.js"
import type { Queryable } from "@mirabase/database"
import { z } from "zod"

import { isInsightProviderConfigured } from "../../adapters/llm.js"
import type { Engine } from "../../engine.js"
import { recordAccessEvent } from "../../access/access-events.js"
import type { AuthContext } from "../../access/auth/index.js"
import { scopeEngine } from "../../access/tenant-scope.js"
import { readVisibleDocumentOutline } from "../../entries/document-outline-read.js"
import { autoSummarizeEnabled } from "../../ingest/stage-summarize.js"
import { readVisibleTableData } from "../../recall/table-read.js"
import type { TableSheet } from "../../tables/model.js"
import { conversationsWithForgetRequests } from "../conversation-masking.js"
import { readLineageOrigin } from "../lineage.js"
import { distillAvailability, forAudience, readMemoryProcessing } from "../memory-processing.js"
import { listDeveloperMemories } from "../memory-view.js"
import { readDeveloperEntry, type DeveloperEntry } from "./developer-entry.js"

/**
 * The File Card (`GET /v2/spaces/{s}/files/card?path=`, `GET /v2/entries/{id}/card`, MCP `mira.files.card`): what an
 * agent needs to decide whether to read a file, without reading it. A read-only projection of data that processing
 * already stored; nothing is computed by a model on read and nothing is written.
 *
 * Authorization is that of reading the file, part by part:
 * - the Entry itself is read with `readDeveloperEntry` (read roots, Space narrowing, metadata scope, agent-private
 *   memories), after the route has resolved the path or id under the same rules as `GET files` / `GET /v2/entries/{id}`;
 * - the outline and table are read with the version-visibility reads of the text and table views;
 * - `key_facts` is `GET /v2/memories?entry_id=` (`listDeveloperMemories`), so a memory the caller could not list is not
 *   on the card;
 * - every `related` Entry is read again with `readDeveloperEntry`; one the caller cannot read is left out, not named.
 *
 * The card describes the version search serves (`current_version_id`), falling back to the latest while the first
 * version is processing: the summary and memories describe that text.
 */

/** Most memories listed in `key_facts`; `key_facts_truncated` says there are more (list them with `GET /v2/memories`). */
export const CARD_KEY_FACTS = 20
/** Most `related` Entries, over all kinds together. */
export const CARD_RELATED = 20
/** Related candidates of one kind read before visibility is judged. */
const RELATED_CANDIDATES = 20

const OutlineItemSchema = z.object({
  level: z.number().int().min(1).max(6),
  title: z.string(),
  anchor: z.object({ char_start: z.number().int().nonnegative() }).strict(),
}).strict()

export const FILE_CARD_COLUMN_TYPES = ["text", "number", "date", "boolean", "mixed", "empty"] as const

export const FileCardSchema = z.object({
  entry_id: z.string(),
  version_id: z.string(),
  space_id: z.string(),
  title: z.string(),
  path: z.string().optional(),
  url: z.string().optional(),
  media_type: z.string(),
  summary: z.string().nullable(),
  outline: z.array(OutlineItemSchema).nullable(),
  key_facts: z.array(z.object({
    memory_id: z.string(),
    text: z.string(),
    kind: z.string(),
    status: z.enum(["candidate", "confirmed"]),
    valid_from: z.string().optional(),
    valid_to: z.string().optional(),
  }).strict()),
  key_facts_truncated: z.literal(true).optional(),
  table: z.object({
    sheet: z.string().nullable(),
    sheets: z.number().int().positive(),
    rows: z.number().int().nonnegative(),
    columns: z.array(z.object({ name: z.string(), type: z.enum(FILE_CARD_COLUMN_TYPES) }).strict()),
    truncated: z.boolean(),
  }).strict().nullable(),
  related: z.array(z.object({
    entry_id: z.string(),
    version_id: z.string(),
    path: z.string().optional(),
    url: z.string().optional(),
    title: z.string(),
    why: z.enum(["copied_from", "superseded_by", "supersedes", "derived_from"]),
  }).strict()),
  state: z.object({
    knowledge: z.enum(["readable", "searchable", "indexed", "failed"]),
    memory: z.enum(["pending", "ready", "skipped", "failed", "none"]),
    summary: z.enum(["ready", "pending", "absent", "withheld"]),
    outline: z.enum(["recorded", "not_recorded", "not_parsed", "withheld"]),
    card_complete: z.boolean(),
  }).strict(),
}).strict()

export type FileCard = z.infer<typeof FileCardSchema>
type Related = FileCard["related"][number]

/** Infers one column's type from the cell types the parser recorded (`TableCell[3]`) on the data rows. */
function columnType(types: ReadonlySet<string>): (typeof FILE_CARD_COLUMN_TYPES)[number] {
  if (types.size === 0) return "empty"
  if (types.size > 1) return "mixed"
  const only = [...types][0]
  return only === "string" ? "text" : only === "number" || only === "date" || only === "boolean" ? only : "mixed"
}

function present(cell: TableCell): boolean {
  return cell[1] !== null && cell[2].trim() !== ""
}

/** Columns with inferred types and the number of data rows below the header, of the first sheet. */
export function tableShape(sheet: TableSheet, grid: TableGrid, sheets: number): NonNullable<FileCard["table"]> {
  const header = sheet.header_row ?? 0
  const data = grid.rows.filter((row) => row[0] > header && row[1].some(present))
  const types = new Map<number, Set<string>>(sheet.columns.map((column) => [column.index, new Set<string>()]))
  for (const row of data) {
    for (const cell of row[1]) if (present(cell)) types.get(cell[0])?.add(cell[3] === "error" ? "mixed" : cell[3])
  }
  return {
    sheet: sheet.name,
    sheets,
    rows: data.length,
    columns: sheet.columns.map((column) => ({ name: column.name, type: columnType(types.get(column.index) ?? new Set()) })),
    truncated: sheet.truncated,
  }
}

async function cardTable(engine: Engine, auth: AuthContext, entryId: string, versionId: string): Promise<FileCard["table"]> {
  const data = await readVisibleTableData(engine, auth, entryId, versionId)
  return data === undefined ? null : tableShape(data.sheet, data.grid, data.sheets.length)
}

async function summaryPending(queryable: Queryable, engine: Engine, auth: AuthContext, entry: DeveloperEntry): Promise<boolean> {
  if (!autoSummarizeEnabled(engine.env) || !isInsightProviderConfigured(engine.summarizer)) return false
  // Summaries are scheduled after publish: before that the text is not summarized yet.
  if (entry.knowledge.state === "readable" || entry.knowledge.state === "searchable") return true
  const rows = await queryable.query(
    `SELECT 1 FROM jobs WHERE tenant = $1 AND entry_id = $2 AND stage = 'summarize' AND status IN ('queued', 'running') LIMIT 1`,
    [auth.tenant_id, entry.id],
  )
  return rows.rows.length > 0
}

function relatedOf(entry: DeveloperEntry, why: Related["why"], versionId?: string): Related {
  return {
    entry_id: entry.id, version_id: versionId ?? entry.latest_version_id,
    ...(entry.file === null ? {} : { path: entry.file.path }), ...(entry.url === undefined ? {} : { url: entry.url }),
    title: entry.title, why,
  }
}

/**
 * Lineage that already exists, every far end read again under the caller's visibility: the copy origin of the first
 * version (`lineage.ts`), near-duplicate supersession in both directions (`entries.superseded_by`, the relate stage),
 * and the sources a generated version was derived from (`artifact_derivations`, `generated_from`).
 */
async function cardRelated(queryable: Queryable, auth: AuthContext, entry: DeveloperEntry, versionId: string): Promise<FileCard["related"]> {
  const candidates: { readonly entryId: string; readonly versionId?: string; readonly why: Related["why"] }[] = []
  const origin = await readLineageOrigin(queryable, auth, entry.id)
  if (origin.kind === "copy" && origin.source?.visible === true && origin.source.purged !== true && origin.source.entry_id !== undefined) {
    candidates.push({ entryId: origin.source.entry_id, why: "copied_from", ...(origin.source.version_id === undefined ? {} : { versionId: origin.source.version_id }) })
  }
  const supersession = await queryable.query<{ readonly id: string; readonly why: "superseded_by" | "supersedes" }>(
    `(SELECT e.superseded_by AS id, 'superseded_by' AS why FROM entries AS e
       WHERE e.tenant = $1 AND e.id = $2 AND e.superseded_by IS NOT NULL)
     UNION ALL
     (SELECT later.id, 'supersedes' AS why FROM entries AS later
       WHERE later.tenant = $1 AND later.superseded_by = $2 AND later.deleted = FALSE
       ORDER BY later.id LIMIT ${String(RELATED_CANDIDATES)})`,
    [auth.tenant_id, entry.id],
  )
  // `superseded_by` names the entry that replaced this one, so the one listed under `supersedes` is the older entry.
  for (const row of supersession.rows) candidates.push({ entryId: row.id, why: row.why === "superseded_by" ? "superseded_by" : "supersedes" })
  const derived = await queryable.query<{ readonly entry_id: string; readonly version_id: string }>(
    `SELECT DISTINCT source.entry_id, source.version_id
       FROM artifacts AS generated
       JOIN artifact_derivations AS edge ON edge.output_artifact_id = generated.id AND edge.relation = 'generated_from'
       JOIN artifacts AS source ON source.id = edge.input_artifact_id AND source.tenant = generated.tenant
      WHERE generated.tenant = $1 AND generated.kind = 'generated' AND generated.version_id = $2 AND source.entry_id IS NOT NULL
      ORDER BY source.entry_id, source.version_id LIMIT ${String(RELATED_CANDIDATES)}`,
    [auth.tenant_id, versionId],
  )
  for (const row of derived.rows) candidates.push({ entryId: row.entry_id, versionId: row.version_id, why: "derived_from" })
  const related: Related[] = []
  const seen = new Set<string>([entry.id])
  for (const candidate of candidates) {
    if (related.length >= CARD_RELATED) break
    const key = `${candidate.why}:${candidate.entryId}`
    if (seen.has(key)) continue
    seen.add(key)
    const far = await readDeveloperEntry(queryable, auth, candidate.entryId)
    if (far !== undefined) related.push(relatedOf(far, candidate.why, candidate.versionId))
  }
  return related
}

/** Builds the card of an Entry the route has already resolved and checked (`locateFile` or the read by id). */
export async function readFileCard(engine: Engine, auth: AuthContext, entry: DeveloperEntry): Promise<FileCard> {
  const scoped = scopeEngine(engine, auth)
  const db = scoped.db
  const versionId = entry.current_version_id ?? entry.latest_version_id
  // A conversation with forget requests in effect has its text masked on read (`conversation-masking.ts`); the summary
  // and outline were made from the unmasked text, so they are withheld rather than shown.
  const withheld = (await conversationsWithForgetRequests(engine, auth, [entry])).has(entry.id)
  const outline = withheld ? undefined : await readVisibleDocumentOutline(db, auth, entry.id, versionId)
  const memories = await listDeveloperMemories(engine, auth, { limit: CARD_KEY_FACTS, entryId: entry.id })
  const memory = await readMemoryProcessing(db, distillAvailability(engine), { tenant: auth.tenant_id, entryId: entry.id, versionId })
  const memoryState = memory === undefined ? "none" : forAudience(memory, auth).state
  const pending = !withheld && entry.summary === undefined && await summaryPending(db, engine, auth, entry)
  const summaryState: FileCard["state"]["summary"] = withheld ? "withheld" : entry.summary !== undefined ? "ready" : pending ? "pending" : "absent"
  const outlineState: FileCard["state"]["outline"] = withheld ? "withheld"
    : outline === undefined ? "not_parsed" : outline.items === undefined ? "not_recorded" : "recorded"
  const knowledge = entry.knowledge.state
  await recordAccessEvent(engine.db, auth, {
    action: "entry.card", resourceKind: "entry", resourceId: entry.id, versionId, spaceId: entry.space_id,
  })
  return {
    entry_id: entry.id,
    version_id: versionId,
    space_id: entry.space_id,
    title: entry.title,
    ...(entry.file === null ? {} : { path: entry.file.path }),
    ...(entry.url === undefined ? {} : { url: entry.url }),
    media_type: entry.file?.media_type ?? "text/plain",
    summary: withheld ? null : entry.summary ?? null,
    outline: outline?.items === undefined ? null : outline.items.map((item) => ({ level: item.level, title: item.title, anchor: { char_start: item.offset } })),
    // Key facts are memory text: credentials masked as in answers (`maskedMemoryJson`). The summary is the file's own.
    key_facts: maskedMemoryJson(memories.data.flatMap((fact) => fact.status === "candidate" || fact.status === "confirmed" ? [{
      memory_id: fact.id, text: fact.text, kind: fact.kind, status: fact.status,
      ...(fact.valid_from === undefined ? {} : { valid_from: fact.valid_from }),
      ...(fact.valid_to === undefined ? {} : { valid_to: fact.valid_to }),
    }] : []), answerMasksSecrets(engine.env)),
    ...(memories.next_cursor === undefined ? {} : { key_facts_truncated: true as const }),
    table: await cardTable(engine, auth, entry.id, versionId),
    related: await cardRelated(db, auth, entry, versionId),
    state: {
      knowledge,
      memory: memoryState,
      summary: summaryState,
      outline: outlineState,
      card_complete: (knowledge === "indexed" || knowledge === "failed") && summaryState !== "pending" && memoryState !== "pending"
        && outlineState !== "not_recorded",
    },
  }
}
