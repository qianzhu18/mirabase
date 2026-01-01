/**
 * Memory layers: different kinds of memory follow different rules, so a rarely used but critical rule is not treated as
 * cold data and events are not treated as duplicates. Layers are not stored; they are computed when read. The pure
 * function serves reports and tests, the SQL fragments serve the runner, and both implement the same table.
 *
 * | Layer | Rule (first match wins) | Dormancy |
 * |---|---|---|
 * | `rule` | `kind` is preference, profile, workflow, lesson or commitment | never |
 * | `decision` | `kind` is decision, progress, task or outcome | yes, with a keep set per kind |
 * | `event` | `kind` is experience or failure, or no earlier match and `valid_from` is set | yes |
 * | `knowledge` | everything else, including summary, idea and unknown kinds | yes |
 *
 * `kind` comes from the closed set of the distillation prompt (`adapters/fact-extraction-prompt.ts`). `progress` is not
 * in that set and is listed harmlessly.
 */

export const MEMORY_LAYERS = ["rule", "decision", "event", "knowledge"] as const
export type MemoryLayer = (typeof MEMORY_LAYERS)[number]

export const RULE_KINDS = ["preference", "profile", "workflow", "lesson", "commitment"] as const
export const DECISION_KINDS = ["decision", "progress", "task", "outcome"] as const
export const EVENT_KINDS = ["experience", "failure"] as const

const RULE_SET: ReadonlySet<string> = new Set(RULE_KINDS)
const DECISION_SET: ReadonlySet<string> = new Set(DECISION_KINDS)
const EVENT_SET: ReadonlySet<string> = new Set(EVENT_KINDS)

/** Returns the layer of a distilled fact. `validFrom` is `facts.valid_from`; only its presence matters. */
export function layerOf(fact: { readonly kind: string | null; readonly validFrom: string | null }): MemoryLayer {
  const kind = fact.kind ?? ""
  if (RULE_SET.has(kind)) return "rule"
  if (DECISION_SET.has(kind)) return "decision"
  if (EVENT_SET.has(kind) || fact.validFrom !== null) return "event"
  return "knowledge"
}

export function layerMaySleep(layer: MemoryLayer): boolean {
  return layer !== "rule"
}

function sqlList(values: readonly string[]): string {
  return values.map((value) => `'${value}'`).join(", ")
}

/**
 * SQL version of `layerOf`, a text expression. `fact` is the alias of `facts` and must be a constant from the call
 * site.
 */
export function layerSql(fact: string): string {
  return `(CASE WHEN ${fact}.kind IN (${sqlList(RULE_KINDS)}) THEN 'rule'
    WHEN ${fact}.kind IN (${sqlList(DECISION_KINDS)}) THEN 'decision'
    WHEN ${fact}.kind IN (${sqlList(EVENT_KINDS)}) OR ${fact}.valid_from IS NOT NULL THEN 'event'
    ELSE 'knowledge' END)`
}

/** SQL for a fact outside the `rule` layer, that is, one that may sleep. A NULL `kind` is outside the `rule` layer. */
export function maySleepSql(fact: string): string {
  return `(${fact}.kind IS NULL OR ${fact}.kind NOT IN (${sqlList(RULE_KINDS)}))`
}
