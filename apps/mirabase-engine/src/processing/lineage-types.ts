import type { Transaction } from "@mirabase/database"

import type { Db } from "../db/db.js"
import type { ProcessingArtifactId, ProcessingRunId } from "../processing-contracts.js"

export const LINEAGE_OPERATIONS = ["capture", "normalize", "index", "snapshot", "publish", "legacy_backfill"] as const
export type LineageOperation = (typeof LINEAGE_OPERATIONS)[number]

export const ARTIFACT_KINDS = [
  "capture",
  "document",
  "chunk",
  "embedding",
  "snapshot",
  "publication",
  "semantic",
  "cache",
  "trace",
  "highlight",
  "tag",
  "generated",
] as const
export type ArtifactKind = (typeof ARTIFACT_KINDS)[number]

export const ARTIFACT_BOUNDARIES = ["l0_raw", "l1_normalized", "l2_index", "l2_semantic"] as const
export type ArtifactBoundary = (typeof ARTIFACT_BOUNDARIES)[number]

export const ARTIFACT_SOURCE_TABLES = [
  "captures",
  "documents",
  "chunks",
  "embeddings",
  "snapshots",
  "versions",
  "facts",
  "processing_cache",
  "recall_traces",
  "highlights",
  "event_tags",
  "purged_hashes",
] as const
export type ArtifactSourceTable = (typeof ARTIFACT_SOURCE_TABLES)[number]

export const DERIVATION_RELATIONS = [
  "normalized",
  "chunked",
  "embedded",
  "snapshotted",
  "published",
  "semantically_derived",
  "cached",
  "traced",
  "highlighted",
  "tagged",
  "generated_from",
] as const
export type DerivationRelation = (typeof DERIVATION_RELATIONS)[number]

export type LineageDb = Db | Transaction

export type ProcessorIdentity = {
  readonly name: string
  readonly version?: string
  readonly modelId?: string
  readonly configHash?: string
}

export type BeginRunInput = {
  readonly tenant: string
  readonly entryId: string
  readonly versionId: string
  readonly jobId?: string
  readonly attempt: number
  readonly operation: LineageOperation
  readonly inputHash: string
  readonly processor: ProcessorIdentity
}

export type RecordArtifactInput = {
  readonly tenant: string
  readonly entryId: string
  readonly versionId: string
  readonly kind: ArtifactKind
  readonly boundary: ArtifactBoundary
  readonly sourceTable: ArtifactSourceTable
  readonly sourceId: string
  readonly contentHash: string
  readonly mediaType?: string
  readonly modelId?: string
  readonly runId: ProcessingRunId
}

export type RecordDerivationInput = {
  readonly runId: ProcessingRunId
  readonly inputArtifactId: ProcessingArtifactId
  readonly outputArtifactId: ProcessingArtifactId
  readonly relation: DerivationRelation
}

export type ArtifactGraphNode = {
  readonly id: ProcessingArtifactId
  readonly kind: ArtifactKind
  readonly boundary: ArtifactBoundary
  readonly contentHash: string
  readonly sourceTable: ArtifactSourceTable
  readonly sourceId: string
}

export type ArtifactGraphEdge = {
  readonly inputArtifactId: ProcessingArtifactId
  readonly outputArtifactId: ProcessingArtifactId
  readonly relation: DerivationRelation
  readonly runId: ProcessingRunId
}

export type ArtifactGraph = {
  readonly nodes: readonly ArtifactGraphNode[]
  readonly edges: readonly ArtifactGraphEdge[]
}

export class LineageStateError extends Error {
  override readonly name = "LineageStateError"

  constructor(
    readonly code:
      | "EMPTY_OUTPUT"
      | "OUTPUT_TOO_LARGE"
      | "MATERIALIZED_SOURCE_MISSING"
      | "ROOT_ARTIFACT_MISSING"
      | "RUN_NOT_RUNNING",
    message: string,
  ) {
    super(message)
  }
}

export class EmbeddingShapeError extends Error {
  override readonly name = "EmbeddingShapeError"

  constructor(
    readonly expected: { readonly count: number; readonly dimension: number },
    readonly actual: { readonly count: number; readonly dimensions: readonly number[] },
  ) {
    super(
      `embedding shape mismatch: expected ${expected.count}x${expected.dimension}, received ${actual.count} vectors`,
    )
  }
}
