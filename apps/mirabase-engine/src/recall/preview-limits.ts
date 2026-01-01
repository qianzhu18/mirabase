/** Frozen version and UTF-8 prefix of an internal share; independent of the public retrieval scope. */
export type PreviewLimit = {
  readonly entry_id: string
  readonly version_id: string
  readonly text_byte_end: number
}

/** Only for queries that have the `chunks c` alias; the CTE of the ordinary scope does not. */
export function chunkPreviewSql(params: unknown[], limits: readonly PreviewLimit[] | undefined): string {
  if (limits === undefined) return ""
  const ids = `$${params.push(limits.map(limit => limit.entry_id))}::text[]`
  const versions = `$${params.push(limits.map(limit => limit.version_id))}::text[]`
  const ends = `$${params.push(limits.map(limit => limit.text_byte_end))}::bigint[]`
  return `AND EXISTS (SELECT 1 FROM unnest(${ids}, ${versions}, ${ends}) w(entry_id, version_id, byte_end)
    WHERE w.entry_id = c.entry_id AND w.version_id = c.version_id
      AND c.char_start IS NOT NULL AND c.char_end IS NOT NULL
      AND c.char_end > c.char_start AND c.char_end <= w.byte_end)`
}
