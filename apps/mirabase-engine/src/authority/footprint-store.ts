import type { CreateEntryRequest } from "../contract.js"
import type { Queryable } from "@mirabase/database"
import { newId } from "../ids.js"
import type { TierWriteIntent } from "../processing-contracts.js"
import { assertNever } from "../processing-contracts.js"

export type FootprintSessionIntent = Extract<TierWriteIntent, { readonly tier: "footprint" }>

export type FootprintRecord = {
  readonly entryId: string
  readonly versionId: string
  readonly tenantId: string
  readonly clientId: string
  readonly sessionId: string
  readonly sourceType: string
  readonly text: string
  readonly createdAt: string
  readonly expiresAt: string
}

export type FootprintScope = {
  readonly tenantId: string
  readonly clientId: string
  readonly sessionId: string
}

export type FootprintSearchScope = FootprintScope & {
  readonly query: string
  readonly limit: number
}

type FootprintRow = {
  readonly entry_id: string
  readonly version_id: string
  readonly tenant: string
  readonly client_id: string
  readonly session_id: string
  readonly source_type: string
  readonly text: string
  readonly created_at: string
  readonly expires_at: string
}

export const DEFAULT_FOOTPRINT_TTL_DAYS = 7
const MILLISECONDS_PER_DAY = 24 * 60 * 60 * 1000

function inputText(input: CreateEntryRequest["input"]): string {
  switch (input.kind) {
    case "content":
      return input.content
    case "url":
      return input.url
    case "file":
      return input.file_id
    case "record":
      return Object.entries(input.fields).map(([key, value]) => `${key}: ${value}`).join("\n")
    case "event":
      return `${input.name}\n${Object.entries(input.payload).map(([key, value]) => `${key}: ${value}`).join("\n")}`
    default:
      return assertNever(input)
  }
}

function relevance(text: string, query: string): number {
  const haystack = text.toLocaleLowerCase()
  const needle = query.trim().toLocaleLowerCase()
  if (needle === "") return 0
  if (haystack.includes(needle)) return 1
  const terms = [...new Set(needle.split(/\s+/u).filter((term) => term !== ""))]
  if (terms.length === 0) return 0
  return terms.filter((term) => haystack.includes(term)).length / terms.length
}

export async function cleanupExpiredFootprints(db: Queryable, cutoff: Date): Promise<void> {
  await db.query(
    `DELETE FROM footprints
      WHERE expires_at <= $1`,
    [cutoff.toISOString()],
  )
}

/** Session footprints are ephemeral to callers but shared durably across engine processes. */
export class FootprintStore {
  readonly #db: Queryable
  readonly #now: () => Date

  constructor(db: Queryable, now: () => Date = () => new Date()) {
    this.#db = db
    this.#now = now
  }

  async write(request: CreateEntryRequest, intent: FootprintSessionIntent): Promise<FootprintRecord> {
    const entryId = newId("fpt")
    const createdAt = this.#now()
    const record: FootprintRecord = {
      entryId,
      versionId: newId("fpv"),
      tenantId: intent.tenant_id,
      clientId: intent.client_id,
      sessionId: intent.session_id,
      sourceType: request.source?.source_type ?? "session",
      text: inputText(request.input),
      createdAt: createdAt.toISOString(),
      expiresAt: intent.expires_at
        ?? new Date(createdAt.getTime() + DEFAULT_FOOTPRINT_TTL_DAYS * MILLISECONDS_PER_DAY).toISOString(),
    }
    await this.#db.query(
      `INSERT INTO footprints (
         entry_id, version_id, tenant, client_id, session_id, source_type, text, created_at, expires_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        record.entryId,
        record.versionId,
        record.tenantId,
        record.clientId,
        record.sessionId,
        record.sourceType,
        record.text,
        record.createdAt,
        record.expiresAt,
      ],
    )
    return record
  }

  async search(scope: FootprintSearchScope): Promise<readonly (FootprintRecord & { readonly score: number })[]> {
    const result = await this.#db.query<FootprintRow>(
      `SELECT entry_id, version_id, tenant, client_id, session_id, source_type, text,
              created_at::text, expires_at::text
        FROM footprints
        WHERE tenant = $1 AND client_id = $2 AND session_id = $3
          AND expires_at > $4`,
      [scope.tenantId, scope.clientId, scope.sessionId, this.#now().toISOString()],
    )
    return result.rows
      .map((row): FootprintRecord => ({
        entryId: row.entry_id,
        versionId: row.version_id,
        tenantId: row.tenant,
        clientId: row.client_id,
        sessionId: row.session_id,
        sourceType: row.source_type,
        text: row.text,
        createdAt: new Date(row.created_at).toISOString(),
        expiresAt: new Date(row.expires_at).toISOString(),
      }))
      .map((record) => ({ ...record, score: relevance(record.text, scope.query) }))
      .filter((record) => record.score > 0)
      .sort((left, right) => right.score - left.score || right.createdAt.localeCompare(left.createdAt))
      .slice(0, scope.limit)
  }

  async clearSession(scope: FootprintScope): Promise<number> {
    const removed = await this.#db.query<{ readonly entry_id: string }>(
      `DELETE FROM footprints
        WHERE tenant = $1 AND client_id = $2 AND session_id = $3
        RETURNING entry_id`,
      [scope.tenantId, scope.clientId, scope.sessionId],
    )
    return removed.rows.length
  }
}
