import type { ProcessingArtifactId, ProcessingRunId } from "../processing-contracts.js"
import { hashParts, stableArtifactId } from "./lineage-hash.js"
import {
  beginRun,
  findArtifact,
  recordArtifact,
  recordArtifacts,
  recordDerivation,
  recordDerivations,
  succeedRun,
} from "./lineage.js"
import type { LineageDb, ProcessorIdentity, RecordArtifactInput } from "./lineage-types.js"
import { LineageStateError } from "./lineage-types.js"

export type StageJobIdentity = {
  readonly id: string
  readonly entryId: string
  readonly versionId: string
  readonly stage: string
  readonly attempt: number
}

export async function beginStageRun(
  db: LineageDb,
  input: {
    readonly tenant: string
    readonly job: StageJobIdentity
    readonly operation: "normalize" | "index" | "snapshot" | "publish"
    readonly processor: ProcessorIdentity
  },
): Promise<ProcessingRunId> {
  return beginRun(db, {
    tenant: input.tenant,
    entryId: input.job.entryId,
    versionId: input.job.versionId,
    jobId: input.job.id,
    attempt: input.job.attempt,
    operation: input.operation,
    inputHash: hashParts([input.job.versionId, input.job.stage, input.job.attempt]),
    processor: input.processor,
  })
}

export async function recordCaptureStage(
  db: LineageDb,
  input: {
    readonly tenant: string
    readonly entryId: string
    readonly versionId: string
    readonly captureId: string
    readonly contentHash: string
    readonly mediaType?: string
  },
): Promise<ProcessingArtifactId> {
  const runId = await beginRun(db, {
    tenant: input.tenant,
    entryId: input.entryId,
    versionId: input.versionId,
    attempt: 0,
    operation: "capture",
    inputHash: input.contentHash,
    processor: { name: "mirabase-capture", version: "1", configHash: hashParts(["capture-schema-v1"]) },
  })
  const artifactId = await recordArtifact(db, {
    tenant: input.tenant,
    entryId: input.entryId,
    versionId: input.versionId,
    kind: "capture",
    boundary: "l0_raw",
    sourceTable: "captures",
    sourceId: input.captureId,
    contentHash: input.contentHash,
    ...(input.mediaType === undefined ? {} : { mediaType: input.mediaType }),
    runId,
  })
  await succeedRun(db, runId, [input.contentHash])
  return artifactId
}

export async function recordDocumentStage(
  db: LineageDb,
  input: {
    readonly tenant: string
    readonly entryId: string
    readonly versionId: string
    readonly captureId: string
    readonly documentId: string
    readonly contentHash: string
    readonly mediaType: string
    readonly runId: ProcessingRunId
  },
): Promise<void> {
  const captureArtifactId = await requiredArtifact(db, {
    kind: "capture",
    sourceTable: "captures",
    sourceId: input.captureId,
  })
  const documentArtifactId = await recordArtifact(db, {
    tenant: input.tenant,
    entryId: input.entryId,
    versionId: input.versionId,
    kind: "document",
    boundary: "l1_normalized",
    sourceTable: "documents",
    sourceId: input.documentId,
    contentHash: input.contentHash,
    mediaType: input.mediaType,
    runId: input.runId,
  })
  await recordDerivation(db, {
    runId: input.runId,
    inputArtifactId: captureArtifactId,
    outputArtifactId: documentArtifactId,
    relation: "normalized",
  })
  await succeedRun(db, input.runId, [input.contentHash])
}

export async function recordIndexStage(
  db: LineageDb,
  input: {
    readonly tenant: string
    readonly entryId: string
    readonly versionId: string
    readonly documentId: string
    readonly modelId: string
    readonly chunks: readonly {
      readonly chunkId: string
      readonly textHash: string
      readonly vectorHash: string
    }[]
    readonly runId: ProcessingRunId
  },
): Promise<void> {
  const documentArtifactId = await requiredArtifact(db, {
    kind: "document",
    sourceTable: "documents",
    sourceId: input.documentId,
  })
  // A long document can have thousands of chunks. Artifact ids are stable content hashes and derivations depend only on
  // those ids, so both layers are computed in memory and written with one batch INSERT each. Idempotency comes from the
  // ids.
  const perChunk = input.chunks.map((chunk) => {
    const chunkArtifact: RecordArtifactInput = {
      tenant: input.tenant,
      entryId: input.entryId,
      versionId: input.versionId,
      kind: "chunk",
      boundary: "l2_index",
      sourceTable: "chunks",
      sourceId: chunk.chunkId,
      contentHash: chunk.textHash,
      mediaType: "text/plain",
      runId: input.runId,
    }
    const embeddingArtifact: RecordArtifactInput = {
      tenant: input.tenant,
      entryId: input.entryId,
      versionId: input.versionId,
      kind: "embedding",
      boundary: "l2_index",
      sourceTable: "embeddings",
      sourceId: chunk.chunkId,
      contentHash: chunk.vectorHash,
      modelId: input.modelId,
      runId: input.runId,
    }
    return {
      chunk,
      chunkArtifact,
      embeddingArtifact,
      chunkArtifactId: stableArtifactId(chunkArtifact),
      embeddingArtifactId: stableArtifactId(embeddingArtifact),
    }
  })
  await recordArtifacts(
    db,
    perChunk.flatMap((entry) => [entry.chunkArtifact, entry.embeddingArtifact]),
  )
  await recordDerivations(
    db,
    perChunk.flatMap((entry) => [
      {
        runId: input.runId,
        inputArtifactId: documentArtifactId,
        outputArtifactId: entry.chunkArtifactId,
        relation: "chunked" as const,
      },
      {
        runId: input.runId,
        inputArtifactId: entry.chunkArtifactId,
        outputArtifactId: entry.embeddingArtifactId,
        relation: "embedded" as const,
      },
    ]),
  )
  await succeedRun(
    db,
    input.runId,
    perChunk.flatMap((entry) => [entry.chunk.textHash, entry.chunk.vectorHash]),
  )
}

export async function recordSnapshotStage(
  db: LineageDb,
  input: {
    readonly tenant: string
    readonly entryId: string
    readonly versionId: string
    readonly captureId: string
    readonly snapshotKey: string
    readonly contentHash: string
    readonly runId: ProcessingRunId
  },
): Promise<void> {
  const captureArtifactId = await requiredArtifact(db, {
    kind: "capture",
    sourceTable: "captures",
    sourceId: input.captureId,
  })
  const snapshotArtifactId = await recordArtifact(db, {
    tenant: input.tenant,
    entryId: input.entryId,
    versionId: input.versionId,
    kind: "snapshot",
    boundary: "l0_raw",
    sourceTable: "snapshots",
    sourceId: input.snapshotKey,
    contentHash: input.contentHash,
    mediaType: "text/html",
    runId: input.runId,
  })
  await recordDerivation(db, {
    runId: input.runId,
    inputArtifactId: captureArtifactId,
    outputArtifactId: snapshotArtifactId,
    relation: "snapshotted",
  })
  await succeedRun(db, input.runId, [input.contentHash])
}

async function requiredArtifact(
  db: LineageDb,
  source: Parameters<typeof findArtifact>[1],
): Promise<ProcessingArtifactId> {
  const artifactId = await findArtifact(db, source)
  if (artifactId === undefined) {
    throw new LineageStateError(
      "ROOT_ARTIFACT_MISSING",
      `missing ${source.kind} artifact for ${source.sourceTable}:${source.sourceId}`,
    )
  }
  return artifactId
}
