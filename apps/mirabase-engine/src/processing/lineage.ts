import {
  parseProcessingArtifactId,
  parseProcessingRunId,
  type ProcessingArtifactId,
  type ProcessingRunId,
} from "../processing-contracts.js"
import { parseProcessorMetadata } from "../processing-contracts/metadata.js"
import { inBatches, rowsPerStatement, valuesTuple } from "../db/sql-batch.js"
import { hashParts, stableArtifactId, stableDerivationId, stableRunId } from "./lineage-hash.js"
import type {
  ArtifactGraph,
  ArtifactGraphEdge,
  ArtifactGraphNode,
  ArtifactKind,
  ArtifactSourceTable,
  BeginRunInput,
  LineageDb,
  RecordArtifactInput,
  RecordDerivationInput,
} from "./lineage-types.js"
import { LineageStateError } from "./lineage-types.js"

export async function beginRun(db: LineageDb, input: BeginRunInput): Promise<ProcessingRunId> {
  parseProcessorMetadata({
    name: input.processor.name,
    ...(input.processor.version === undefined ? {} : { version: input.processor.version }),
    ...(input.processor.modelId === undefined ? {} : { model_id: input.processor.modelId }),
    ...(input.processor.configHash === undefined ? {} : { config_hash: input.processor.configHash }),
  })
  const runId = stableRunId(input)
  await db.query(
    `INSERT INTO processing_runs (
       id, tenant, entry_id, version_id, job_id, operation, status, input_hash,
       processor_name, processor_version, model_id, config_hash
     )
     VALUES ($1, $2, $3, $4, $5, $6, 'running', $7, $8, $9, $10, $11)
     ON CONFLICT (id) DO NOTHING`,
    [
      runId,
      input.tenant,
      input.entryId,
      input.versionId,
      input.jobId ?? null,
      input.operation,
      input.inputHash,
      input.processor.name,
      input.processor.version ?? null,
      input.processor.modelId ?? null,
      input.processor.configHash ?? null,
    ],
  )
  return runId
}

export async function succeedRun(db: LineageDb, runId: ProcessingRunId, outputHashes: readonly string[]): Promise<void> {
  const outputHash = hashParts([...outputHashes].sort())
  const result = await db.query<{ readonly id: string }>(
    `UPDATE processing_runs
        SET status = 'succeeded', output_hash = $2, finished_at = now()
      WHERE id = $1 AND status = 'running'
      RETURNING id`,
    [runId, outputHash],
  )
  if (result.rows[0] === undefined) {
    throw new LineageStateError("RUN_NOT_RUNNING", `processing run ${runId} is not running`)
  }
}

export async function failRun(db: LineageDb, runId: ProcessingRunId, errorCode: string): Promise<void> {
  const result = await db.query<{ readonly id: string }>(
    `UPDATE processing_runs
        SET status = 'failed', error_code = $2, finished_at = now()
      WHERE id = $1 AND status = 'running'
      RETURNING id`,
    [runId, errorCode],
  )
  if (result.rows[0] === undefined) {
    throw new LineageStateError("RUN_NOT_RUNNING", `processing run ${runId} is not running`)
  }
}

const ARTIFACT_COLUMNS = 12
const DERIVATION_COLUMNS = 5

/**
 * Records artifacts in a batch. Ids are stable content hashes from `stableArtifactId`, independent of write order;
 * duplicates are absorbed by ON CONFLICT.
 */
export async function recordArtifacts(
  db: LineageDb,
  inputs: readonly RecordArtifactInput[],
): Promise<readonly ProcessingArtifactId[]> {
  const artifactIds = inputs.map((input) => stableArtifactId(input))
  for (const batch of inBatches(inputs, rowsPerStatement(ARTIFACT_COLUMNS))) {
    const params: unknown[] = []
    const tuples = batch.map((input) => {
      const tuple = valuesTuple(params.length, ARTIFACT_COLUMNS)
      params.push(
        stableArtifactId(input),
        input.tenant,
        input.entryId,
        input.versionId,
        input.kind,
        input.boundary,
        input.sourceTable,
        input.sourceId,
        input.contentHash,
        input.mediaType ?? null,
        input.modelId ?? null,
        input.runId,
      )
      return tuple
    })
    await db.query(
      `INSERT INTO artifacts (
         id, tenant, entry_id, version_id, kind, boundary, source_table, source_id,
         content_hash, media_type, model_id, created_by_run_id
       )
       VALUES ${tuples.join(", ")}
       ON CONFLICT (id) DO NOTHING`,
      params,
    )
  }
  return artifactIds
}

export async function recordArtifact(
  db: LineageDb,
  input: RecordArtifactInput,
): Promise<ProcessingArtifactId> {
  await recordArtifacts(db, [input])
  return stableArtifactId(input)
}

export async function recordDerivations(
  db: LineageDb,
  inputs: readonly RecordDerivationInput[],
): Promise<void> {
  for (const batch of inBatches(inputs, rowsPerStatement(DERIVATION_COLUMNS))) {
    const params: unknown[] = []
    const tuples = batch.map((input) => {
      const tuple = valuesTuple(params.length, DERIVATION_COLUMNS)
      params.push(
        stableDerivationId(input),
        input.runId,
        input.inputArtifactId,
        input.outputArtifactId,
        input.relation,
      )
      return tuple
    })
    await db.query(
      `INSERT INTO artifact_derivations (
         id, run_id, input_artifact_id, output_artifact_id, relation
       )
       VALUES ${tuples.join(", ")}
       ON CONFLICT (id) DO NOTHING`,
      params,
    )
  }
}

export async function recordDerivation(db: LineageDb, input: RecordDerivationInput): Promise<void> {
  await recordDerivations(db, [input])
}

export async function findArtifact(
  db: LineageDb,
  source: {
    readonly kind: ArtifactKind
    readonly sourceTable: ArtifactSourceTable
    readonly sourceId: string
    readonly modelId?: string
  },
): Promise<ProcessingArtifactId | undefined> {
  const artifactId = stableArtifactId(source)
  const result = await db.query<{ readonly id: string }>("SELECT id FROM artifacts WHERE id = $1", [artifactId])
  const row = result.rows[0]
  return row === undefined ? undefined : parseProcessingArtifactId(row.id)
}

export async function readArtifactGraph(db: LineageDb, root: ProcessingArtifactId): Promise<ArtifactGraph> {
  const nodes = await db.query<ArtifactGraphNode>(
    `WITH RECURSIVE graph_nodes AS (
       SELECT id, kind, boundary, content_hash, source_table, source_id
         FROM artifacts WHERE id = $1
       UNION
       SELECT output.id, output.kind, output.boundary, output.content_hash,
              output.source_table, output.source_id
         FROM graph_nodes input
         JOIN artifact_derivations edge ON edge.input_artifact_id = input.id
         JOIN artifacts output ON output.id = edge.output_artifact_id
     )
     SELECT id, kind, boundary, content_hash AS "contentHash",
            source_table AS "sourceTable", source_id AS "sourceId"
       FROM graph_nodes ORDER BY kind, id`,
    [root],
  )
  if (nodes.rows[0] === undefined) {
    throw new LineageStateError("ROOT_ARTIFACT_MISSING", `artifact ${root} does not exist`)
  }
  const edges = await db.query<ArtifactGraphEdge>(
    `WITH RECURSIVE graph_edges AS (
       SELECT run_id, input_artifact_id, output_artifact_id, relation
         FROM artifact_derivations WHERE input_artifact_id = $1
       UNION
       SELECT edge.run_id, edge.input_artifact_id, edge.output_artifact_id, edge.relation
         FROM graph_edges prior
         JOIN artifact_derivations edge ON edge.input_artifact_id = prior.output_artifact_id
     )
     SELECT run_id AS "runId", input_artifact_id AS "inputArtifactId",
            output_artifact_id AS "outputArtifactId", relation
       FROM graph_edges ORDER BY input_artifact_id, output_artifact_id`,
    [root],
  )
  return {
    nodes: nodes.rows.map((node) => ({ ...node, id: parseProcessingArtifactId(node.id) })),
    edges: edges.rows.map((edge) => ({ ...edge, runId: parseProcessingRunId(edge.runId) })),
  }
}
