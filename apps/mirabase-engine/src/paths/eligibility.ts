import type { EntryRow } from "../entries/entry-state.js"

/**
 * Reports whether an entry may appear in the path tree and the change feed. Agent private memories and profiles may
 * not: a path puts the entry in `tree`, and the change feed tells every reader of the Space that it exists. Both must
 * use this one rule.
 */
export function pathCanBeLinked(entry: Pick<EntryRow, "tier" | "memory_scope" | "source_type">): boolean {
  return entry.tier === "knowledge"
    && (entry.memory_scope == null || entry.memory_scope === "project")
    && entry.source_type !== "agent_profile"
}
