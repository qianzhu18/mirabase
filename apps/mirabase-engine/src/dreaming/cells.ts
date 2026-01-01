import { suppressionScopes } from "../consolidation/fact-suppressions.js"

/**
 * A dream runs per cell: the `project` cell of a Space, or the private cell `agent:<principal id>` of one agent. The
 * cell derives from `entries.memory_scope`: NULL and `project` are the project cell, a value starting with `agent:` is
 * that agent's cell, and any other value belongs to no cell and is not dreamed. Cells map one-to-one to suppression
 * scopes (`fact-suppressions.ts`), so the exclusive lock D1 takes to write is the lock forget takes.
 */
export type DreamCell = "project" | `agent:${string}`

export const PROJECT_CELL = "project" satisfies DreamCell

const AGENT_PREFIX = "agent:"

export function agentCell(principalId: string): DreamCell {
  return `${AGENT_PREFIX}${principalId}`
}

export function agentOfCell(cell: string): string | undefined {
  return cell.startsWith(AGENT_PREFIX) && cell.length > AGENT_PREFIX.length ? cell.slice(AGENT_PREFIX.length) : undefined
}

export function isDreamCell(value: string): value is DreamCell {
  return value === PROJECT_CELL || agentOfCell(value) !== undefined
}

/**
 * SQL expression for the cell of an entry. A value that belongs to no cell is returned as is and equals no cell.
 * `alias` must be a constant from the call site.
 */
export function entryCellSql(alias: string): string {
  return `(CASE WHEN ${alias}.memory_scope IS NULL OR ${alias}.memory_scope = 'project' THEN 'project' ELSE ${alias}.memory_scope END)`
}

export function entryInCellSql(alias: string, cellPlaceholder: string): string {
  return `${entryCellSql(alias)} = ${cellPlaceholder}`
}

/** Returns the suppression scope of a cell: the same key forget locks exclusively and writes suppressions under. */
export function suppressionScopeOfCell(spaceId: string, cell: DreamCell): string {
  return suppressionScopes({ id: "", collection_id: spaceId, memory_scope: cell === PROJECT_CELL ? null : cell }).shared
}
