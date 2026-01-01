import { chunkSpans } from "@mirabase/chunking"
import { z } from "zod"
import type { Queryable } from "@mirabase/database"
import { CONTENT_MAX_CHARS } from "../contract.js"
import { vectorLiteral } from "../db/db.js"
import { embedderDimensions } from "../adapters/embedding.js"
import type { Engine } from "../engine.js"
import { newId } from "../ids.js"
import { commitFencedJob } from "../jobs/fencing.js"
import { currentJobSignal } from "../jobs/job-signal.js"
import type { ProcessingRunId } from "../processing-contracts.js"
import { hashBytes, hashParts } from "../processing/lineage-hash.js"
import { recordIndexStage } from "../processing/lineage-stage.js"
import { EmbeddingShapeError, LineageStateError } from "../processing/lineage-types.js"
import { PermanentProcessingError } from "../processing-contracts/permanent.js"
import { inBatches, rowsPerStatement } from "../db/sql-batch.js"
import { parseTimeAnchors } from "../consolidation/timeparse.js"
import { chunkIndexText, ftsDocument } from "@mirabase/lexical"
import { chunkLocatorSets, ChunkEvidenceMetadataSchema, evidenceUnitKind } from "@mirabase/evidence"
import { insertJob } from "./enqueue.js"
import { log } from "../observability/logger.js"
import { clearEmbeddingHandoff, readEmbeddingHandoff, storeEmbeddingHandoff, type EmbeddedTexts } from "../entries/embedding-handoff.js"
import { readVersionCues, replaceVersionCueEmbeddings, type EmbeddedCue } from "../memory/applicability-cue-embeddings.js"
import type { JobRow } from "./job-row.js"
import { embedCues } from "./stage-cue.js"
import { entryRetiredForProcessing } from "./stage-deletion.js"
import { nativeNoteChunkSpans } from "./native-note-sections.js"
import { tableChunks } from "../tables/chunks.js"
import { tableRangeLocator } from "../tables/locator.js"
import { TableMetadataSchema } from "../tables/model.js"

// Maximum number of chunks per version; exceeding it fails explicitly with the reason.
//
// It must cover any text within the input limit: chunks include overlap with the previous chunk, and text whose
// paragraphs are just over half of TARGET (about 260 characters) makes every paragraph its own chunk, so 2 million
// characters can produce about 7,600 chunks. Text and web files above the input limit are already rejected at parse
// (`adapters/parsers.ts`).
//
// Exceeding the limit and producing no chunk at all are both permanent failures: rerunning the same text gives the same
// result. The error string starts with a machine prefix (`document_too_large:` / `no_chunks:`) from which the public
// `error_code` is derived (as with `not_configured:`), so clients do not offer a retry.
export const MAX_INDEX_CHUNKS = 8_000
// Columns per row of the batched INSERT, used to derive how many rows fit in one statement (see sql-batch.ts).
const CHUNK_COLUMNS = 13
// Embeddings are batched by row count, not by the parameter limit: a row has only three parameters, which would allow
// over ten thousand rows per statement, but each row carries the text of a whole vector. One such INSERT for a long
// document with thousands of chunks can hit the statement timeout (db-config.ts) and roll back the whole index
// transaction.
const EMBEDDING_ROWS_PER_STATEMENT = 500

const ReusableVectorSchema = z.array(z.number())

/**
 * Unchanged chunks reuse vectors of the same model and the same index text from other versions of the entry; only
 * changed chunks are embedded.
 *
 * The test is identical index text (title plus chunk text, the output of `chunkIndexText`), not identical chunk text:
 * when the title changes, every chunk's index text changes and its vector must be recomputed. The model must match, for
 * the same reason relate compares only within one model.
 *
 * Candidates are fetched by the new chunks' text (`text = ANY`); the previous version's vectors are not loaded
 * wholesale.
 *
 * The target version of an explicit reprocess never reuses: it is a request to recompute from the original and has its
 * own fingerprint cache for unchanged parameters. Reusing old vectors there would defeat a reprocess meant to replace
 * bad vectors.
 */
/**
 * Number of texts embedded before each save to the handoff table: two rounds at 10 texts per request and up to 12
 * concurrent requests.
 */
const EMBED_SLICE_TEXTS = 240

// Reuse candidates are read on two paths, each with its own index. A single `OR` with `IN (subquery)` becomes a hashed
// subplan filter in PostgreSQL, leaving no index condition on `chunks`, so every index job would scan the whole table
// across tenants.
// 1. Other versions of the same entry: `entry_id = $1`, using `chunks_entry_ix`.
// 2. Originals with identical bytes: first find at most three published versions in the same tenant through
//    `versions_original_sha256_ix`, then read their chunks by `version_id = ANY`, using `chunks_version_ix`.
// Reuse requires the same tenant (row-level security; the originals path also joins entries by tenant explicitly), the
// same model, a vector length equal to the current dimension (checked after reading) and identical index text. The
// target version of an explicit reprocess reuses on neither path. `stage-index-reuse-plan.test.ts` asserts that both
// paths have index conditions.

/**
 * Chunks with matching text on other versions of the same entry. $1 entry, $2 this version, $3 model, $4 texts of the
 * new chunks.
 */
export const REUSE_SAME_ENTRY_SQL = `SELECT c.text, d.title, array_to_json(e.vec_f32)::text AS vector_json
       FROM chunks c
       JOIN documents d ON d.id = c.document_id
       JOIN embeddings e ON e.chunk_id = c.id AND e.model = $3 AND e.vec_f32 IS NOT NULL
      WHERE c.entry_id = $1 AND c.version_id <> $2 AND c.text = ANY($4::text[])
        AND NOT EXISTS (SELECT 1 FROM reprocess_requests rr WHERE rr.target_version_id = $2)`

/**
 * Other published versions in the same tenant whose original has identical bytes, at most three, so duplicate files in
 * one import are not each embedded. The vectors are copied into new rows, so deleting or cleaning the source does not
 * affect this version; provenance remains this version's own chunks. $1 this version, $2 tenant.
 */
export const REUSE_TWIN_VERSIONS_SQL = `SELECT twin.id FROM versions AS twin
       JOIN entries AS twin_entry ON twin_entry.id = twin.entry_id AND twin_entry.tenant = $2
      WHERE twin.original_sha256 = (SELECT own.original_sha256 FROM versions AS own WHERE own.id = $1)
        AND twin.id <> $1 AND twin.status = 'published'
      LIMIT 3`

/**
 * Chunks with matching text on those versions. $1 version ids, $2 model, $3 texts of the new chunks, $4 this version
 * (the target of an explicit reprocess does not reuse).
 */
export const REUSE_TWIN_CHUNKS_SQL = `SELECT c.text, d.title, array_to_json(e.vec_f32)::text AS vector_json
       FROM chunks c
       JOIN documents d ON d.id = c.document_id
       JOIN embeddings e ON e.chunk_id = c.id AND e.model = $2 AND e.vec_f32 IS NOT NULL
      WHERE c.version_id = ANY($1::text[]) AND c.text = ANY($3::text[])
        AND NOT EXISTS (SELECT 1 FROM reprocess_requests rr WHERE rr.target_version_id = $4)`

type ReuseCandidate = { readonly text: string; readonly title: string | null; readonly vector_json: string }

/**
 * Returns the vectors this version can reuse, keyed by index text (title plus chunk text): those on other versions of
 * the same entry plus those on originals with identical bytes in the same tenant. Exported for tests that count the
 * rows each statement returns.
 */
export async function readReusableVectors(
  db: Queryable,
  input: {
    readonly entryId: string; readonly versionId: string; readonly tenant: string; readonly model: string; readonly dimension: number
    readonly texts: readonly string[]; readonly indexTexts: readonly string[]
  },
): Promise<Map<string, number[]>> {
  const reusable = new Map<string, number[]>()
  const distinctTexts = [...new Set(input.texts)]
  const keep = (rows: readonly ReuseCandidate[]): void => {
    for (const row of rows) {
      const vector = ReusableVectorSchema.safeParse(JSON.parse(row.vector_json))
      if (vector.success && vector.data.length === input.dimension) reusable.set(chunkIndexText(row.title, row.text), vector.data)
    }
  }
  keep((await db.query<ReuseCandidate>(REUSE_SAME_ENTRY_SQL, [input.entryId, input.versionId, input.model, distinctTexts])).rows)
  // Originals with identical bytes are read one at a time; the next is read only for chunks the previous did not cover,
  // which avoids reading duplicate vectors. Coverage is judged by index text (title plus chunk text), the reuse
  // criterion; if one original's vectors come from another model, the next is read.
  const twins = (await db.query<{ readonly id: string }>(REUSE_TWIN_VERSIONS_SQL, [input.versionId, input.tenant])).rows
  for (const twin of twins) {
    const uncovered = [...new Set(input.texts.filter((_, index) => !reusable.has(input.indexTexts[index] ?? "")))]
    if (uncovered.length === 0) break
    keep((await db.query<ReuseCandidate>(REUSE_TWIN_CHUNKS_SQL, [[twin.id], input.model, uncovered, input.versionId])).rows)
  }
  return reusable
}

async function embedWithReuse(
  engine: Engine,
  job: JobRow,
  texts: readonly string[],
  indexTexts: readonly string[],
): Promise<{ readonly vectors: number[][]; readonly unsaved: EmbeddedTexts }> {
  const dimension = embedderDimensions(engine.embedder)
  const reusable = await readReusableVectors(engine.db, {
    entryId: job.entry_id, versionId: job.version_id, tenant: job.tenant, model: engine.embedder.model, dimension, texts, indexTexts,
  })
  // Chunks already embedded by the near-duplicate check at write time (`/v1` writes, `entries/embedding-handoff.ts`) and
  // slices embedded and saved by an earlier attempt are not embedded again. The rows are deleted only when this version
  // commits (`clearEmbeddingHandoff`), so they survive failed attempts.
  const handedOff = await readEmbeddingHandoff(engine.db, { versionId: job.version_id, model: engine.embedder.model, texts: indexTexts })
  for (const [text, vector] of handedOff) {
    if (vector.length === dimension && !reusable.has(text)) reusable.set(text, vector)
  }
  const missing = [...new Set(indexTexts.filter((text) => !reusable.has(text)))]
  // In-flight embedding requests stop when the job is cancelled, deleted or loses its lease, instead of being stopped
  // by the fence only at commit: embedding a long document is dozens of billed calls.
  //
  // A long document is embedded in slices and each slice is saved to the handoff table
  // (`entries/embedding-handoff.ts`): when a rate limit interrupts and the job reruns after backoff, it reads back the
  // slices already paid for and embeds only the rest. The rows are deleted in the commit transaction, when the vectors
  // are in embeddings.
  const fresh: number[][] = []
  const sliced = missing.length > EMBED_SLICE_TEXTS
  // The slice embedded but not yet saved to the handoff table (the last slice, or a whole document that is not sliced):
  // the caller saves it if the commit fails (`runIndex`).
  let unsaved: EmbeddedTexts = { texts: [], vectors: [] }
  for (let start = 0; start < missing.length; start += EMBED_SLICE_TEXTS) {
    const slice = missing.slice(start, start + EMBED_SLICE_TEXTS)
    const vectors = await engine.embedder.embed(slice, "document", currentJobSignal())
    if (vectors.length !== slice.length) {
      throw new EmbeddingShapeError(
        { count: missing.length, dimension },
        { count: fresh.length + vectors.length, dimensions: [...fresh, ...vectors].map((vector) => vector.length) },
      )
    }
    fresh.push(...vectors)
    if (sliced && start + EMBED_SLICE_TEXTS < missing.length) {
      await storeEmbeddingHandoff(engine.db, { tenant: job.tenant, versionId: job.version_id, model: engine.embedder.model,
        embedded: { texts: slice, vectors } })
    } else {
      unsaved = { texts: slice, vectors }
    }
  }
  const embedded = new Map(missing.map((text, index) => [text, fresh[index] ?? []]))
  return { vectors: indexTexts.map((text) => reusable.get(text) ?? embedded.get(text) ?? []), unsaved }
}

export async function runIndex(engine: Engine, job: JobRow, runId: ProcessingRunId): Promise<void> {
  const result = await engine.db.query<{
    readonly id: string
    readonly title: string | null
    readonly content: string
    readonly meta: Record<string, unknown> | null
    readonly occurred_at: string | null
  }>(
    `SELECT d.id, d.title, d.content, d.meta, e.occurred_at
     FROM documents d JOIN entries e ON e.id = $2
     WHERE d.version_id = $1`,
    [job.version_id, job.entry_id],
  )
  const document = result.rows[0]
  if (document === undefined) {
    throw new LineageStateError(
      "MATERIALIZED_SOURCE_MISSING",
      `document missing for version ${job.version_id}`,
    )
  }

  // The character limit is checked again here (the same number as at the entry point and in text parsing): over-long
  // text parsed and stored before the limit existed reruns only index on retry and skips the parse gate, and would
  // otherwise be embedded in full on every retry.
  if (document.content.length > CONTENT_MAX_CHARS) {
    throw new PermanentProcessingError(
      `document_too_large: document has ${document.content.length} characters, limit is ${CONTENT_MAX_CHARS}; split it into smaller documents`,
    )
  }

  const tables = tableChunks(document.content, document.meta)
  const tableMetadata = tables === undefined ? undefined : TableMetadataSchema.parse(document.meta?.["table"])
  const spans = tables ?? nativeNoteChunkSpans(document.content, document.meta) ?? chunkSpans(document.content)
  const texts = spans.map((span) => span.text)
  const outlinePaths = document.meta?.["modality"] === "xmind" ? xmindHeadingPaths(document.content, spans) : undefined
  if (texts.length === 0) {
    throw new PermanentProcessingError("no_chunks: the text yields no searchable chunks (chunker produced no chunks)")
  }
  // Pipeline-side backstop: the entry point's content limit does not cover text produced by PDF, OCR or web extraction,
  // which is chunked and embedded as well. Without a bound one huge document could issue hundreds of embedding
  // requests, hold tens of thousands of vectors in memory and commit a transaction inserting tens of thousands of rows.
  if (texts.length > MAX_INDEX_CHUNKS) {
    throw new PermanentProcessingError(
      `document_too_large: document produced ${texts.length} chunks, limit is ${MAX_INDEX_CHUNKS}; split it into smaller documents`,
    )
  }

  // Time normalization: relative times in the content are converted to absolute ranges against occurred_at and written
  // only to documents.meta.time_anchors for the distillation layer and callers; the source text, chunk text and index
  // text are unchanged. Without occurred_at there is no trustworthy anchor and nothing is written, since a wrong
  // conversion is worse than none.
  const timeAnchors =
    document.occurred_at === null ? [] : parseTimeAnchors(document.content, new Date(document.occurred_at))

  // Chunk positions in the text become the locator columns of chunks. Page numbers apply only to PDFs and scans,
  // decided by documents.meta.modality, not by whether page_ranges has content.
  const locators = chunkLocatorSets(document.content, spans, document.meta)

  // Contextual chunks: the title travels with every chunk into the index (embedding + FTS), so a query that names the
  // title matches even when a chunk body never repeats it. The stored chunk text stays verbatim.
  const indexTexts = texts.map((text) => chunkIndexText(document.title, text))
  const { vectors, unsaved } = await embedWithReuse(engine, job, texts, indexTexts)
  const dimensions = vectors.map((vector) => vector.length)
  const expected = embedderDimensions(engine.embedder)
  if (vectors.length !== texts.length || dimensions.some((dimension) => dimension !== expected)) {
    throw new EmbeddingShapeError(
      { count: texts.length, dimension: expected },
      { count: vectors.length, dimensions },
    )
  }

  // Version centroid = mean of chunk vectors; powers supersede detection and
  // proactive surfacing at entry granularity.
  const centroid = new Array<number>(expected).fill(0)
  for (const vector of vectors) {
    for (const [index, value] of vector.entries()) centroid[index] = (centroid[index] ?? 0) + value
  }
  const mean = centroid.map((value) => value / vectors.length)
  const cues = await embedVersionCues(engine, job)

  // All-or-nothing: a crash mid-index must never leave a version half-indexed.
  await keepEmbeddingsIfCommitFails(engine, job, unsaved, () => commitFencedJob(engine.db, job, async (tx) => {
    // The entry is deleted and its derived data cleared: chunks and vectors are not reinserted (see
    // `entryRetiredForProcessing`). The handoff rows are still deleted, after locking the version row (lock order
    // below).
    if (await entryRetiredForProcessing(tx, job, runId)) {
      await tx.query("SELECT 1 FROM versions WHERE id = $1 FOR NO KEY UPDATE", [job.version_id])
      await clearEmbeddingHandoff(tx, job.version_id)
      return
    }
    await tx.query("DELETE FROM chunks WHERE version_id = $1", [job.version_id])
    // Compute every row first (shape validation still throws inside the transaction), then insert in batches.
    // Row-by-row INSERTs on a long document are pure round-trip overhead. A multi-row INSERT changes no visible
    // semantics: it is still all or nothing in the same fenced transaction.
    const chunkIds = texts.map(() => newId("chk"))
    const rows = texts.map((text, seq) => {
      const indexText = indexTexts[seq]
      const vector = vectors[seq]
      const locator = locators[seq]
      const chunkId = chunkIds[seq]
      if (indexText === undefined || vector === undefined || locator === undefined || chunkId === undefined) {
        throw new EmbeddingShapeError(
          { count: texts.length, dimension: expected },
          { count: vectors.length, dimensions },
        )
      }
      const table = tables?.[seq]?.table
      const sheet = table === undefined ? undefined : tableMetadata?.sheets[table.sheet_index]
      const evidence = ChunkEvidenceMetadataSchema.parse({
        format: "mirabase.chunk-evidence/1",
        unit_kind: evidenceUnitKind(document.meta?.["modality"]),
        content_hash: hashBytes(text),
        locators: table !== undefined && sheet !== undefined ? [tableRangeLocator(sheet, table)]
          : outlinePaths === undefined ? locator.locations : [{ type: "heading", heading_path: outlinePaths[seq], block_id: chunkId, text_range: { start: 0, end: Buffer.byteLength(text) } }],
        ...(table === undefined ? {} : { table }),
        parent_id: null,
        prev_id: chunkIds[seq - 1] ?? null,
        next_id: chunkIds[seq + 1] ?? null,
        speaker_or_author: null,
      })
      return { chunkId, seq, text, fts: ftsDocument(indexText), vector, locator: locator.columns, evidence }
    })
    for (const batch of inBatches(rows, rowsPerStatement(CHUNK_COLUMNS))) {
      const params: unknown[] = []
      const tuples = batch.map((row) => {
        const base = params.length
        params.push(
          row.chunkId,
          job.entry_id,
          job.version_id,
          document.id,
          row.seq,
          row.text,
          row.fts,
          row.locator.charStart,
          row.locator.charEnd,
          row.locator.page,
          row.locator.startMs,
          row.locator.endMs,
          JSON.stringify(row.evidence),
        )
        return (
          `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, ` +
          `to_tsvector('simple', $${base + 7}), $${base + 8}, $${base + 9}, $${base + 10}, ` +
          `$${base + 11}, $${base + 12}, $${base + 13}::jsonb)`
        )
      })
      await tx.query(
        `INSERT INTO chunks
           (id, entry_id, version_id, document_id, seq, text, fts, char_start, char_end, page, start_ms, end_ms, evidence_meta)
         VALUES ${tuples.join(", ")}`,
        params,
      )
    }
    // Only `vec_f32` is written. The legacy `vec` column was dropped with the `vector` extension in migration 0039, and
    // the value cannot be derived through `::vector` because that type may not exist in the database (a fresh install
    // never installs the extension). The text from `vectorLiteral` is split directly into `real[]`: `vectorLiteral`
    // rounds each component to 6 decimal places, so the result equals what the pgvector round trip produced.
    for (const batch of inBatches(rows, EMBEDDING_ROWS_PER_STATEMENT)) {
      const params: unknown[] = []
      const tuples = batch.map((row) => {
        const base = params.length
        params.push(row.chunkId, engine.embedder.model, vectorLiteral(row.vector))
        return (
          `($${base + 1}, $${base + 2}, ` +
          `string_to_array(trim(both '[]' from $${base + 3}), ',')::real[])`
        )
      })
      await tx.query(
        `INSERT INTO embeddings (chunk_id, model, vec_f32) VALUES ${tuples.join(", ")}`,
        params,
      )
    }
    const indexedChunks = rows.map((row) => ({
      chunkId: row.chunkId,
      textHash: hashBytes(row.text),
      vectorHash: hashParts([engine.embedder.model, ...row.vector]),
    }))
    await tx.query("DELETE FROM doc_embeddings WHERE version_id = $1", [job.version_id])
    await tx.query(
      `INSERT INTO doc_embeddings (version_id, entry_id, model, vec_f32)
       VALUES ($1, $2, $3, string_to_array(trim(both '[]' from $4), ',')::real[])`,
      [job.version_id, job.entry_id, engine.embedder.model, vectorLiteral(mean)],
    )
    await replaceVersionCueEmbeddings(tx, {
      tenant: job.tenant, entryId: job.entry_id, versionId: job.version_id, model: engine.embedder.model, cues,
    })
    // Time anchors are stored in the same transaction as the index: rerunning index overwrites the key as a whole and
    // leaves no old conversion.
    if (timeAnchors.length > 0) {
      await tx.query(
        `UPDATE documents SET meta = COALESCE(meta, '{}'::jsonb) || jsonb_build_object('time_anchors', $1::jsonb)
         WHERE id = $2`,
        [JSON.stringify(timeAnchors), document.id],
      )
    }
    await tx.query("UPDATE versions SET status = 'indexed', error = NULL, updated_at = now() WHERE id = $1", [
      job.version_id,
    ])
    // The handoff rows share the transaction with this version's result: deleted on commit, kept for the rerun
    // otherwise (lease lost, error).
    //
    // Lock order: version row first, then handoff rows. All three paths that touch both follow it: here (the previous
    // statement updates the version row, this one deletes the handoff rows), purge (deletes the version row, cascading
    // to the handoff rows) and the watchdog's expiry cleanup (`jobs/watchdog.ts`: locks the version row, skipping it if
    // unavailable, then deletes the handoff rows). Do not move this statement to the start of the transaction: deleting
    // the handoff rows first is the opposite order to purge, and the two would deadlock on the same version until
    // `deadlock_timeout`.
    await clearEmbeddingHandoff(tx, job.version_id)
    await recordIndexStage(tx, {
      tenant: job.tenant,
      entryId: job.entry_id,
      versionId: job.version_id,
      documentId: document.id,
      modelId: engine.embedder.model,
      chunks: indexedChunks,
      runId,
    })
    await insertJob(tx, { tenant: job.tenant, entryId: job.entry_id, versionId: job.version_id, stage: "publish", after: job.id })
  }))
}

/**
 * The "applies when" cues of a memory version (`memory/applicability-cue-embeddings.ts`), embedded as queries: a cue
 * reads like a request and is matched against the task of a context request, which is embedded as a query too. They are
 * written with the version's chunks and centroid in the index transaction. Empty for any other entry, and for a memory
 * whose writer gave none: the cue stage after publish generates those (`stage-cue.ts`).
 */
async function embedVersionCues(engine: Engine, job: JobRow): Promise<readonly EmbeddedCue[]> {
  return embedCues(engine, await readVersionCues(engine.db, job.version_id))
}

/**
 * Runs the commit and, if it fails, saves the slice just embedded and not yet stored to the handoff table before
 * rethrowing. The last slice, and a whole document of up to 240 texts, are otherwise not saved, so a failed commit
 * (lease lost, statement timeout, deadlock) would embed and pay for them again on the rerun. Nothing extra is issued on
 * a normal commit; if the save fails (tenant being deleted, database error) one log line is written and the original
 * error is still thrown. A process crash cannot be saved and the rerun embeds again.
 */
async function keepEmbeddingsIfCommitFails(engine: Engine, job: JobRow, unsaved: EmbeddedTexts, commit: () => Promise<void>): Promise<void> {
  try {
    await commit()
  } catch (error) {
    if (unsaved.texts.length > 0) {
      await storeEmbeddingHandoff(engine.db, { tenant: job.tenant, versionId: job.version_id, model: engine.embedder.model, embedded: unsaved })
        .catch((storeError: unknown) => { log.warn("index.embedding_handoff_store_failed", { version_id: job.version_id }, storeError) })
    }
    throw error
  }
}
import { xmindHeadingPaths } from "../adapters/xmind.js"
