import { contextContentKindsSql } from "../entries/agent-memory-policy.js"

/** Read selectors for context only. `RecallAuthorityBoundary` still decides access. */
export type ContextReadSelection = {
  /** Server-selected one-hop references only; never accept these from an index or client. */
  readonly relatedRefs?: ReadonlySet<string>
  readonly includeKinds?: readonly ("passages" | "memory" | "agent_profile")[]
  /** Only the final authorization pass carries the full text; before reranking only chunks are read. */
  readonly includeSource?: true
  /**
   * References built in this request from authoritative history documents. Prefixes from external candidates are not
   * trusted.
   */
  readonly documentRefs?: ReadonlySet<string>
  readonly entryIds?: readonly string[]
  readonly folderIds?: readonly string[]
  readonly asOf?: string
  /**
   * The developer API `as_of`. Every rehydration keeps only chunks of entries that may contribute at that moment and
   * only of their version of the moment (`readAdmissibleVersionsAt`): existed then, not in the trash then, not
   * superseded by then. Candidates are still drawn from current versions (the index holds nothing else), so what
   * passes is the text of entries unchanged since; nothing written later can pass, whichever branch proposed it.
   *
   * Not combined with `asOf`, which is the `/v1` context selector and picks the version by publish time: a restore or
   * a reprocess publishes the same version again and would move it past the moment.
   */
  readonly strictAsOf?: string
  readonly pins?: readonly { readonly entry_id: string; readonly version_id: string }[]
}

export function historicalContext(selection: ContextReadSelection | undefined): boolean {
  return selection?.asOf !== undefined || selection?.pins !== undefined || selection?.relatedRefs !== undefined
}

/**
 * Pins take priority. `as_of` selects the last version by actual publish time; NRC also occupies a version slot, so it
 * cannot be used to revive earlier text.
 */
export function contextVersionSql(selection: ContextReadSelection, params: unknown[]): string {
  let version = "en.current_version_id"
  if (selection.asOf !== undefined) version = `(SELECT cv.id FROM versions cv WHERE cv.entry_id = en.id
    AND cv.status IN ('published', 'no_recallable_content')
    AND COALESCE(cv.published_at, cv.created_at) <= $${params.push(selection.asOf)}::timestamptz
    ORDER BY COALESCE(cv.published_at, cv.created_at) DESC, cv.created_at DESC, cv.id DESC LIMIT 1)`
  if (selection.pins !== undefined) {
    const pins = `$${params.push(JSON.stringify(selection.pins))}::jsonb`
    version = `COALESCE((SELECT pin.version_id FROM jsonb_to_recordset(${pins}) pin(entry_id text, version_id text)
      WHERE pin.entry_id = en.id), ${version})`
  }
  const selected = `c.version_id = ${version}`
  return selection.relatedRefs === undefined ? selected : `(${selected} OR c.id = ANY($${params.push([...selection.relatedRefs])}::text[]))`
}

export function contextDocumentRef(documentId: string, start: number, end: number): string {
  return `context-document:${documentId}:${start}:${end}`
}

export function parseContextDocumentRef(id: string): { document_id: string; start_byte: number; end_byte: number } | undefined {
  const match = /^context-document:([^:]+):(\d+):(\d+)$/u.exec(id)
  if (match === null) return undefined
  const start = Number(match[2])
  const end = Number(match[3])
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start || end > 100_000_000) return undefined
  return { document_id: match[1]!, start_byte: start, end_byte: end }
}

/**
 * Builds temporary chunks inside the context query only. Nothing is stored and the retrieval cleanup of old versions is
 * unchanged.
 */
export function contextChunkSource(chunkIds: readonly string[], idsParam: string, params: unknown[], trustedRefs?: ReadonlySet<string>): string {
  const refs = chunkIds.flatMap((id) => {
    const ref = trustedRefs?.has(id) === true ? parseContextDocumentRef(id) : undefined
    return ref === undefined ? [] : [ref]
  })
  if (refs.length === 0) return "chunks"
  const param = `$${params.push(JSON.stringify(refs))}::jsonb`
  return `(SELECT id, entry_id, version_id, document_id, seq, text, page, start_ms, end_ms,
        char_start, char_end, evidence_meta, created_at FROM chunks WHERE id = ANY(${idsParam})
    UNION ALL
    SELECT 'context-document:' || doc.id || ':' || ref.start_byte || ':' || ref.end_byte,
      ver.entry_id, doc.version_id, doc.id, ref.start_byte,
      convert_from(substring(convert_to(doc.content, 'UTF8') FROM ref.start_byte + 1 FOR ref.end_byte - ref.start_byte), 'UTF8'),
      NULL::int, NULL::float8, NULL::float8, ref.start_byte, ref.end_byte, NULL::jsonb, doc.created_at
    FROM jsonb_to_recordset(${param}) ref(document_id text, start_byte int, end_byte int)
    JOIN documents doc ON doc.id = ref.document_id JOIN versions ver ON ver.id = doc.version_id
    WHERE ref.end_byte <= octet_length(doc.content))`
}

export function contextScopeSql(selection: ContextReadSelection, params: unknown[], entryAlias = "en"): string {
  const clauses: string[] = []
  if (selection.includeKinds !== undefined) clauses.push(contextContentKindsSql("en", selection.includeKinds))
  // A pin admits only the named entries; other superseded content cannot re-enter the current context through a history
  // branch.
  if (selection.asOf === undefined && (selection.pins !== undefined || selection.relatedRefs !== undefined)) {
    const exceptions = ["en.superseded_by IS NULL"]
    if (selection.pins !== undefined) exceptions.push(`en.id = ANY($${params.push(selection.pins.map(pin => pin.entry_id))}::text[])`)
    if (selection.relatedRefs !== undefined) exceptions.push(`c.id = ANY($${params.push([...selection.relatedRefs])}::text[])`)
    clauses.push(`(${exceptions.join(" OR ")})`)
  }
  if (selection.entryIds !== undefined) clauses.push(`en.id = ANY($${params.push(selection.entryIds)}::text[])`)
  if (selection.folderIds !== undefined) clauses.push(`EXISTS (
    WITH RECURSIVE selected_folders AS (
      SELECT f.id FROM folders f WHERE f.tenant = en.tenant AND f.collection_id = en.collection_id
        AND f.deleted = FALSE AND f.id = ANY($${params.push(selection.folderIds)}::text[])
      UNION
      SELECT child.id FROM folders child JOIN selected_folders parent ON child.parent_id = parent.id
        WHERE child.tenant = en.tenant AND child.collection_id = en.collection_id AND child.deleted = FALSE
    ) SELECT 1 FROM entry_folders ef JOIN selected_folders folder ON folder.id = ef.folder_id
       WHERE ef.tenant = en.tenant AND ef.entry_id = en.id)`)
  return clauses.length === 0 ? "TRUE" : clauses.join(" AND ").replace(/\ben\./gu, `${entryAlias}.`)
}
