import type { AuthContext } from "../access/auth/index.js"
import { scopeEngine } from "../access/tenant-scope.js"
import { attributePredecessorsOf } from "../consolidation/attribute-revision.js"
import {
  compileProfile, PROFILE_KINDS, profileSectionOf, type CompiledProfile, type ProfileSection, type RankedProfileItem,
} from "../dreaming/profile-render.js"
import type { Engine } from "../engine.js"
import { DIRECTIVE_KIND } from "../memory/directive-guard.js"

/** `source_type` of an Entry ingested from a URL (`entry-ingest.ts`). */
const WEB_PAGE_SOURCE_TYPE = "web"
import { revisionsOf, visibleEntryMemoryRowsSql, visibleFactRowsSql, type VisibleFactRow } from "./memory-view.js"

/**
 * Reads for the profile of a Space (`MIRABASE_MEMORY_PROFILE`): the rule-layer memories and the current values of the
 * user's single-valued attributes, as the caller can read them now. No model call, no write, no stored document: the
 * profile is put together from memory rows on every read, so a source that is edited, trashed, purged or forgotten
 * changes the next read and its ETag.
 *
 * Not what a web page says: facts distilled from an ingested page (`source_type` `web`) are about the page's own
 * subject, so "the developer docs are at …" never lands under Identity. Conversations, the user's own files and texts,
 * and memories written directly still count: a note "I prefer short answers" is about the user. A forget request (kind
 * `directive`) is not a statement about the user either.
 *
 * Visibility is that of `GET /v2/memories?space_id=`: both branches come from `memory-view.ts` unchanged (Space
 * narrowing, read root, an agent's private memories, trash, suppression). What the caller cannot read is not counted
 * either: `sources` counts readable entries only, and a replaced value is named only when the caller can read it.
 *
 * Left out, like in `MEMORY.md`: values replaced by a newer one (`revisionsOf`; a line stated in several entries goes
 * only when every one of them was replaced) and dormant facts. Statements of a sensitive category are kept, unlike in
 * `MEMORY.md`: where the person lives or who their family is is what a profile is asked for, the read is explicit, and
 * `GET /v2/memories` lists the same memories.
 */

/** Rows read per branch. The token budget holds far fewer lines; beyond this the profile reports `truncated`. */
const PROFILE_ROW_LIMIT = 300

export type ProfileQuery = {
  readonly spaceId: string
  readonly scope: "project" | "agent"
  readonly sections?: readonly ProfileSection[] | undefined
  readonly maxTokens?: number | undefined
  readonly candidates: boolean
  /** Attribute revision edges exist only with evidence-based distillation; without it the two revision reads are skipped. */
  readonly revisions: boolean
}

type FactRow = VisibleFactRow & {
  readonly lifecycle: string | null
  readonly attribute: string | null
  readonly attribute_category: string | null
  readonly live_rows: number
  readonly stale_rows: number
}

type EntryRow = Omit<VisibleFactRow, "cell" | "statement_key">

async function readFactRows(engine: Engine, auth: AuthContext, query: ProfileQuery): Promise<readonly FactRow[]> {
  const params: unknown[] = []
  const visible = visibleFactRowsSql(params, auth, { spaceId: query.spaceId, excludeDormant: true })
  const tenant = `$${params.push(auth.tenant_id)}`
  return (await scopeEngine(engine, auth).db.query<FactRow>(
    `SELECT m.*, f.status AS lifecycle, attr.name AS attribute, attr.category AS attribute_category,
            COALESCE(own.live_rows, 0) AS live_rows, COALESCE(own.stale_rows, 0) AS stale_rows
       FROM (${visible}) AS m
       JOIN facts f ON f.tenant = ${tenant} AND f.id = m.id
       JOIN entries src ON src.tenant = f.tenant AND src.id = m.entry_id AND src.source_type <> $${params.push(WEB_PAGE_SOURCE_TYPE)}
       LEFT JOIN LATERAL (
         SELECT c.predicate ->> 'name' AS name, c.predicate ->> 'category' AS category
           FROM claims c
          WHERE c.tenant = f.tenant AND c.source_fact_id = f.id AND c.recorded_to IS NULL AND c.typing = 'typed'
            AND c.predicate ->> 'cardinality' = 'single' AND lower(c.predicate ->> 'subject') = 'user'
            AND c.predicate ->> 'name' IS NOT NULL
          ORDER BY c.recorded_from DESC, c.id LIMIT 1
       ) AS attr ON TRUE
       LEFT JOIN LATERAL (
         SELECT count(*) FILTER (WHERE p.state = 'live')::int AS live_rows, count(*) FILTER (WHERE p.state = 'stale')::int AS stale_rows
           FROM memory_provenance p
          WHERE p.tenant = f.tenant AND p.memory_kind = 'fact' AND p.memory_id = f.id AND p.origin = 'source'
            AND p.entry_id = m.entry_id
       ) AS own ON TRUE
      WHERE m.scope = $${params.push(query.scope)} AND m.status = ANY($${params.push(query.candidates ? ["confirmed", "candidate"] : ["confirmed"])}::text[])
        AND m.kind <> $${params.push(DIRECTIVE_KIND)}
        AND (m.kind = ANY($${params.push([...PROFILE_KINDS])}::text[]) OR attr.name IS NOT NULL)
      ORDER BY m.created_text DESC, m.id
      LIMIT ${String(PROFILE_ROW_LIMIT + 1)}`,
    params,
  )).rows
}

async function readEntryRows(engine: Engine, auth: AuthContext, query: ProfileQuery): Promise<readonly EntryRow[]> {
  const params: unknown[] = []
  const visible = visibleEntryMemoryRowsSql(params, auth, query.spaceId)
  return (await scopeEngine(engine, auth).db.query<EntryRow>(
    `SELECT m.* FROM (${visible}) AS m
      WHERE m.scope = $${params.push(query.scope)} AND m.status = 'confirmed' AND m.kind = ANY($${params.push([...PROFILE_KINDS])}::text[])
      ORDER BY m.created_text DESC, m.id
      LIMIT ${String(PROFILE_ROW_LIMIT + 1)}`,
    params,
  )).rows
}

type Group = { readonly lead: FactRow; readonly members: readonly FactRow[] }

/** One line per statement: facts of the same cell, sentence and status are one group, led by the smallest id. */
function groupsOf(rows: readonly FactRow[]): readonly Group[] {
  const groups = new Map<string, FactRow[]>()
  for (const row of rows) {
    const key = JSON.stringify([row.cell, row.statement_key, row.status])
    groups.set(key, [...groups.get(key) ?? [], row])
  }
  return [...groups.values()].map((members) => {
    const sorted = [...members].sort((left, right) => left.id.localeCompare(right.id))
    return { lead: sorted[0] as FactRow, members: sorted }
  })
}

function candidateOf(row: FactRow) {
  return {
    kind: row.kind, lifecycle: row.lifecycle ?? undefined,
    attribute: row.attribute ?? undefined, attributeCategory: row.attribute_category ?? undefined,
  }
}

/** The confirmed facts among `ids` the caller can read in this Space, with their cell. */
async function readableInSpace(engine: Engine, auth: AuthContext, spaceId: string, ids: readonly string[]): Promise<ReadonlyMap<string, VisibleFactRow>> {
  if (ids.length === 0) return new Map()
  const params: unknown[] = []
  const visible = visibleFactRowsSql(params, auth, { spaceId, memoryIds: [...new Set(ids)] })
  const rows = (await scopeEngine(engine, auth).db.query<VisibleFactRow>(`${visible} AND status = 'confirmed'`, params)).rows
  return new Map(rows.map((row) => [row.id, row]))
}

/**
 * The value each of these facts replaced, when the caller can read it as a confirmed memory of the same Space and
 * cell. Revision edges are linked per Space and cell; a stray edge from elsewhere must not put another cell's text into
 * this profile.
 */
async function replacedValues(
  engine: Engine, auth: AuthContext, spaceId: string, cells: ReadonlyMap<string, string>,
): Promise<ReadonlyMap<string, { readonly id: string; readonly text: string }>> {
  const edges = (await attributePredecessorsOf(scopeEngine(engine, auth).db, auth.tenant_id, [...cells.keys()]))
  if (edges.length === 0) return new Map()
  const readable = await readableInSpace(engine, auth, spaceId, edges.map((edge) => edge.factId))
  const replaced = new Map<string, { readonly id: string; readonly text: string; readonly since: string }>()
  // Several older values can point at one successor after a relink; the one it took over from last is the one replaced.
  for (const edge of [...edges].sort((left, right) => left.factId.localeCompare(right.factId))) {
    const older = readable.get(edge.factId)
    const known = replaced.get(edge.successorFactId)
    if (older !== undefined && older.cell === cells.get(edge.successorFactId) && (known === undefined || edge.since > known.since)) {
      replaced.set(edge.successorFactId, { id: older.id, text: older.text, since: edge.since })
    }
  }
  return new Map([...replaced].map(([id, { since: _since, ...value }]) => [id, value]))
}

export async function readSpaceProfile(engine: Engine, auth: AuthContext, query: ProfileQuery): Promise<CompiledProfile> {
  const [facts, entries] = await Promise.all([readFactRows(engine, auth, query), readEntryRows(engine, auth, query)])
  const overflow = facts.length > PROFILE_ROW_LIMIT || entries.length > PROFILE_ROW_LIMIT
  const groups = groupsOf(facts.slice(0, PROFILE_ROW_LIMIT))
  const confirmedIds = groups.filter((group) => group.lead.status === "confirmed").flatMap((group) => group.members.map((member) => member.id))
  const revisions = query.revisions && confirmedIds.length > 0 ? await revisionsOf(scopeEngine(engine, auth).db, auth, confirmedIds) : undefined
  // A line is replaced only by a newer value of the same Space and cell; `revisionsOf` judges that the caller can read
  // the newer value, not where it lives.
  const successors = revisions === undefined ? new Map<string, VisibleFactRow>()
    : await readableInSpace(engine, auth, query.spaceId, [...revisions.values()].map((revision) => revision.current.id))
  const replaced = (member: FactRow): boolean => successors.get(revisions?.get(member.id)?.current.id ?? "")?.cell === member.cell
  const current = groups.filter((group) => !group.members.every(replaced))
  const replaces = query.revisions && current.length > 0
    ? await replacedValues(engine, auth, query.spaceId, new Map(current.flatMap((group) => group.members.map((member) => [member.id, member.cell] as const))))
    : new Map<string, { readonly id: string; readonly text: string }>()

  const items: RankedProfileItem[] = []
  for (const { lead, members } of current) {
    // The section follows the member that has an attribute, if any: the same sentence distilled twice may be typed once.
    const typed = members.find((member) => member.attribute !== null) ?? lead
    const section = profileSectionOf(candidateOf(typed))
    if (section === undefined) continue
    const replaced = members.map((member) => replaces.get(member.id)).find((value) => value !== undefined)
    items.push({
      id: lead.id, text: lead.text, kind: lead.kind, basis: "stated", status: lead.status === "candidate" ? "candidate" : "confirmed",
      ...(typed.attribute === null ? {} : { attribute: typed.attribute }),
      ...(lead.valid_from === null ? {} : { valid_from: lead.valid_from }),
      ...(replaced === undefined ? {} : { replaces: replaced }),
      sources: new Set(members.map((member) => member.entry_id)).size,
      ...(members.every((member) => member.live_rows === 0 && member.stale_rows > 0) ? { stale: true as const } : {}),
      section, created_at: lead.created_text, updated_at: members.map((member) => member.updated_text).sort().at(-1) ?? lead.updated_text,
    })
  }
  for (const row of entries.slice(0, PROFILE_ROW_LIMIT)) {
    const section = profileSectionOf({ kind: row.kind })
    if (section === undefined) continue
    items.push({
      id: row.id, text: row.text, kind: row.kind, basis: "written", status: "confirmed",
      ...(row.valid_from === null ? {} : { valid_from: row.valid_from }),
      sources: 1, section, created_at: row.created_text, updated_at: row.updated_text,
    })
  }
  const compiled = compileProfile(items, { sections: query.sections, maxTokens: query.maxTokens })
  return overflow ? { ...compiled, truncated: true } : compiled
}
