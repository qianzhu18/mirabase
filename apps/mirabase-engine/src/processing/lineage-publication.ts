import { parseProcessingArtifactId, type ProcessingRunId } from "../processing-contracts.js"
import { recordArtifact, recordDerivations, succeedRun } from "./lineage.js"
import type { LineageDb } from "./lineage-types.js"

export async function recordPublicationStage(
  db: LineageDb,
  input: {
    readonly tenant: string
    readonly entryId: string
    readonly versionId: string
    readonly contentHash: string
    readonly runId: ProcessingRunId
  },
): Promise<void> {
  const publicationArtifactId = await recordArtifact(db, {
    tenant: input.tenant,
    entryId: input.entryId,
    versionId: input.versionId,
    kind: "publication",
    boundary: "l2_index",
    sourceTable: "versions",
    sourceId: input.versionId,
    contentHash: input.contentHash,
    runId: input.runId,
  })
  const inputs = await db.query<{ readonly id: string }>(
    `SELECT id FROM artifacts
      WHERE version_id = $1 AND kind IN ('embedding', 'snapshot')
      ORDER BY id`,
    [input.versionId],
  )
  // Written in one batch to avoid a round trip per chunk. Order does not matter: derivation ids are stable content
  // hashes from `stableDerivationId`, and duplicates are absorbed by ON CONFLICT.
  await recordDerivations(
    db,
    inputs.rows.map((row) => ({
      runId: input.runId,
      inputArtifactId: parseProcessingArtifactId(row.id),
      outputArtifactId: publicationArtifactId,
      relation: "published" as const,
    })),
  )
  await succeedRun(db, input.runId, [input.contentHash])
}
