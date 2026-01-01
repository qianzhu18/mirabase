/**
 * SQL key of "the same statement": forgetting finds siblings in the same cell with it, and dreaming groups with the
 * same key, so there is no second normalisation.
 *
 * Coarser than the fingerprint: it only finds siblings and groups. A statement it misses is stopped by the fingerprint
 * (`fact-suppressions.ts`) at the next distillation. `value` is an SQL expression that call sites only pass as a
 * constant or a placeholder; it never takes request input.
 */
export function statementKeySql(value: string): string {
  return `lower(btrim(regexp_replace(normalize(${value}, NFKC), '\\s+', ' ', 'g')))`
}
