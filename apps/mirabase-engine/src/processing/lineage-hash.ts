import { createHash } from "node:crypto"

import {
  parseProcessingArtifactId,
  parseProcessingRunId,
  type ProcessingArtifactId,
  type ProcessingRunId,
} from "../processing-contracts.js"
import type { ArtifactKind, ArtifactSourceTable, DerivationRelation, LineageOperation } from "./lineage-types.js"

export function hashBytes(value: Uint8Array | string): string {
  return createHash("sha256").update(value).digest("hex")
}

// Input is batched before it is fed to the digest. SHA-256 is streaming, so update(a).update(b) equals update(a+b);
// batching only reduces the number of calls. Do not change the frame format (`length:value;`): it prevents ambiguity,
// so ["a","b"] and ["ab",""] hash differently, and lineage-hash.test.ts pins golden values.
const HASH_FLUSH_BYTES = 8192

export function hashParts(parts: readonly (number | string)[]): string {
  const digest = createHash("sha256")
  let pending = ""
  for (const part of parts) {
    const value = String(part)
    pending += `${Buffer.byteLength(value, "utf8")}:${value};`
    if (pending.length >= HASH_FLUSH_BYTES) {
      digest.update(pending)
      pending = ""
    }
  }
  if (pending.length > 0) digest.update(pending)
  return digest.digest("hex")
}

export function stableRunId(input: {
  readonly jobId?: string
  readonly versionId: string
  readonly operation: LineageOperation
  readonly attempt: number
  readonly inputHash: string
}): ProcessingRunId {
  return parseProcessingRunId(
    `run_${hashParts([input.jobId ?? input.versionId, input.operation, input.attempt, input.inputHash]).slice(0, 32)}`,
  )
}

export function stableArtifactId(input: {
  readonly kind: ArtifactKind
  readonly sourceTable: ArtifactSourceTable
  readonly sourceId: string
  readonly modelId?: string
}): ProcessingArtifactId {
  return parseProcessingArtifactId(
    `art_${hashParts([input.kind, input.sourceTable, input.sourceId, input.modelId ?? ""]).slice(0, 32)}`,
  )
}

export function stableDerivationId(input: {
  readonly inputArtifactId: ProcessingArtifactId
  readonly outputArtifactId: ProcessingArtifactId
  readonly relation: DerivationRelation
}): string {
  return `drv_${hashParts([input.inputArtifactId, input.outputArtifactId, input.relation]).slice(0, 32)}`
}
