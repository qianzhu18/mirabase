import type { Transaction } from "@mirabase/database"
import type { ParsedDocument, TableGrid } from "@mirabase/document-parsing"
import type { Engine } from "../engine.js"
import { EngineError } from "../engine-error.js"
import { requireExternalObjects } from "../entries/external-objects.js"
import type { JobRow } from "../ingest/job-row.js"
import type { ProcessingRunId } from "../processing-contracts.js"
import { hashBytes } from "../processing/lineage-hash.js"
import { findArtifact, recordArtifact, recordDerivation } from "../processing/lineage.js"
import { TableGridSchema, TableMetadataSchema, type TableSheet } from "./model.js"
import { assertActiveLease } from "../jobs/lease-guard.js"

export const TABLE_GRID_MEDIA_TYPE = "application/vnd.mirabase.table-grid+json"
export const tableGridObjectId = (versionId: string, runId: string, index: number): string => `table-grid-${versionId}-${runId}-${index}`
export const tableGridKey = (versionId: string, runId: string, index: number): string => `table-grids/${versionId}/${runId}/${index}.json`

/** Persist the exact sidecar targets BEFORE PUT. A crash or lease loss leaves a purgeable
 * intent, never an unregistered object. The version document is still committed only by
 * the parse fence; reads cannot observe these intents as a table. */
export async function prepareTableGrids(engine: Engine, job: JobRow, runId: ProcessingRunId, parsed: ParsedDocument): Promise<ParsedDocument> {
  if (parsed.tableGrids === undefined) return parsed
  const table = TableMetadataSchema.parse(parsed.meta?.["table"])
  const objects = engine.captureOriginStore === "object" ? requireExternalObjects(engine) : undefined
  if (objects !== undefined && objects.objectRefFor === undefined) throw new EngineError("table_store_unavailable", 503, "Table storage requires deterministic object references")
  await engine.db.transaction(async (tx) => {
    await assertActiveLease(tx, job)
    for (const [index, grid] of parsed.tableGrids!.entries()) {
      const sheet = table.sheets[index]
      if (sheet === undefined) throw new Error("table grid/sheet cardinality mismatch")
      sheet.grid_ref = objects?.objectRefFor?.({ tenantId: job.tenant, objectId: tableGridObjectId(job.version_id, runId, index) }) ?? tableGridKey(job.version_id, runId, index)
      sheet.grid_hash = hashBytes(Buffer.from(JSON.stringify(grid), "utf8"))
      await recordArtifact(tx, { tenant: job.tenant, entryId: job.entry_id, versionId: job.version_id,
        kind: "document", boundary: "l1_normalized", sourceTable: "snapshots", sourceId: sheet.grid_ref,
        contentHash: sheet.grid_hash, mediaType: TABLE_GRID_MEDIA_TYPE, runId })
    }
  })
  return { ...parsed, meta: { ...parsed.meta, table } }
}

/**
 * Existing artifacts are a lineage registry, not a payload store. Grid sidecars use the existing
 * L0/object snapshot storage, registered as normalized document artifacts with a distinct MIME.
 * The small references live in documents.meta.table; cell arrays never do. Called inside the
 * parse fencing transaction, before recordDocumentStage marks the run successful.
 */
export async function storeTableGrids(engine: Engine, tx: Transaction, job: JobRow, runId: ProcessingRunId, captureId: string, parsed: ParsedDocument): Promise<ParsedDocument> {
  if (parsed.tableGrids === undefined) return parsed
  const table = TableMetadataSchema.parse(parsed.meta?.["table"])
  const capture = await findArtifact(tx, { kind: "capture", sourceTable: "captures", sourceId: captureId })
  if (capture === undefined) throw new Error("table capture artifact missing")
  for (const [index, grid] of parsed.tableGrids.entries()) {
    const sheet = table.sheets[index]
    if (sheet === undefined) throw new Error("table grid/sheet cardinality mismatch")
    const body = Buffer.from(JSON.stringify(grid), "utf8")
    const localKey = tableGridKey(job.version_id, runId, index)
    const ref = engine.captureOriginStore === "object"
      ? await requireExternalObjects(engine).putObject({ tenantId: job.tenant, objectId: tableGridObjectId(job.version_id, runId, index), body, mediaType: TABLE_GRID_MEDIA_TYPE })
      : (await engine.l0.put(localKey, body, { media_type: TABLE_GRID_MEDIA_TYPE }), localKey)
    const contentHash = hashBytes(body)
    if (sheet.grid_ref !== ref || sheet.grid_hash !== contentHash) throw new Error("table storage reference differs from its persisted intent")
    const artifactId = await recordArtifact(tx, { tenant: job.tenant, entryId: job.entry_id, versionId: job.version_id,
      kind: "document", boundary: "l1_normalized", sourceTable: "snapshots", sourceId: ref, contentHash, mediaType: TABLE_GRID_MEDIA_TYPE, runId })
    await recordDerivation(tx, { runId, inputArtifactId: capture, outputArtifactId: artifactId, relation: "normalized" })
    sheet.grid_ref = ref; sheet.grid_hash = contentHash
  }
  return { ...parsed, meta: { ...parsed.meta, table } }
}

/** Callers authorize the version before reading and recheck after the asynchronous object read. */
export async function loadTableGrid(engine: Engine, tenant: string, sheet: TableSheet): Promise<TableGrid> {
  if (sheet.grid_ref === undefined || sheet.grid_hash === undefined) throw new EngineError("table_unavailable", 503, "Table grid is not materialized")
  let bytes: Uint8Array
  try {
    bytes = sheet.grid_ref.startsWith("table-grids/")
      ? await engine.l0.getBytes(sheet.grid_ref)
      : await requireExternalObjects(engine).readObject({ tenantId: tenant, objectRef: sheet.grid_ref })
  } catch {
    throw new EngineError("table_unavailable", 503, "Table grid is temporarily unavailable")
  }
  if (hashBytes(bytes) !== sheet.grid_hash) throw new EngineError("table_unavailable", 503, "Table grid checksum mismatch")
  const grid = TableGridSchema.parse(JSON.parse(new TextDecoder().decode(bytes)))
  if (grid.sheet !== sheet.name) throw new EngineError("table_unavailable", 503, "Table grid sheet mismatch")
  return grid
}
