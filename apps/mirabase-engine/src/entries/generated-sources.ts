import { z } from "zod"
import type { Queryable } from "@mirabase/database"
import type { WriteActor } from "../authority/write-authority.js"
import { entrySpaceAccessPredicate, type SpaceAccessMode } from "../access/space-access.js"
import { EngineError } from "../engine-error.js"
import { parseProcessingArtifactId } from "../processing-contracts.js"
import { beginRun, recordArtifact, recordDerivations, succeedRun } from "../processing/lineage.js"
import { hashParts } from "../processing/lineage-hash.js"
import type { LineageDb } from "../processing/lineage-types.js"
import { agentMemoryVisibilitySql } from "./agent-memory-policy.js"

export const GeneratedSourcesSchema = z.array(z.object({
  entry_id: z.string().min(1).max(256), version_id: z.string().min(1).max(256),
}).strict()).max(128)
export type GeneratedSource = z.infer<typeof GeneratedSourcesSchema>[number]

type SourceAuthority = {
  /** Internal predicate compiled from the request's narrowed folder scope. */
  readonly sourcePredicate?: string
  readonly principalId?: string
  readonly grantId?: string
  readonly spaceIds?: readonly string[]
  readonly mode?: SpaceAccessMode
}

/** IDs and their current visibility are selected in the same SQL snapshot as the content. */
export function generatedSourcesSql(versionSql: string, params: unknown[], authority?: SourceAuthority): string {
  const access = authority === undefined ? "TRUE" : sourceAccessSql(params, authority)
  return `COALESCE((SELECT jsonb_agg(jsonb_build_object('entry_id', s.entry_id, 'version_id', s.version_id) ORDER BY s.entry_id, s.version_id)
    FROM (SELECT DISTINCT source_entry.id AS entry_id, source_version.id AS version_id
      FROM artifacts generated
      JOIN artifact_derivations edge ON edge.output_artifact_id = generated.id AND edge.relation = 'generated_from'
      JOIN artifacts source_artifact ON source_artifact.id = edge.input_artifact_id
      JOIN entries source_entry ON source_entry.id = source_artifact.entry_id AND source_entry.tenant = generated.tenant
      JOIN versions source_version ON source_version.id = source_artifact.version_id AND source_version.entry_id = source_entry.id
      WHERE generated.kind = 'generated' AND generated.version_id = ${versionSql}
        AND source_version.index_state = 'indexed' AND source_entry.deleted = FALSE AND ${access}) s), '[]'::jsonb)`
}

function sourceAccessSql(params: unknown[], authority: SourceAuthority): string {
  // Legacy/non-cloud recall may not expose private references without an owner identity.
  const space = authority.principalId === undefined ? "TRUE"
    : entrySpaceAccessPredicate("source_entry", `$${params.push(authority.principalId)}`, authority.mode ?? "acl")
  const scope = authority.spaceIds === undefined ? "TRUE" : `source_entry.collection_id = ANY($${params.push(authority.spaceIds)}::text[])`
  return `${space} AND ${scope} AND ${agentMemoryVisibilitySql("source_entry", params, authority.principalId, authority.grantId)} AND (${authority.sourcePredicate ?? "TRUE"})`
}

export function staleGeneratedSourcesSql(versionSql: string): string {
  return `EXISTS (SELECT 1 FROM artifacts generated JOIN artifact_invalidations invalid ON invalid.artifact_id = generated.id
    WHERE generated.kind = 'generated' AND generated.version_id = ${versionSql})`
}

/** Used only while the authenticated write transaction owns the target. No content is read. */
export async function sameGeneratedSources(db: Queryable, versionId: string, requested: readonly GeneratedSource[] | undefined): Promise<boolean> {
  const rows = await db.query<{ sources: GeneratedSource[] }>(`SELECT COALESCE(jsonb_agg(DISTINCT jsonb_build_object('entry_id', a.entry_id, 'version_id', a.version_id)), '[]'::jsonb) AS sources
    FROM artifacts g JOIN artifact_derivations d ON d.output_artifact_id = g.id AND d.relation = 'generated_from'
    JOIN artifacts a ON a.id = d.input_artifact_id WHERE g.kind = 'generated' AND g.version_id = $1`, [versionId])
  const key = (refs: readonly GeneratedSource[]) => JSON.stringify([...new Set(refs.map(r => JSON.stringify([r.entry_id, r.version_id])))].sort())
  return key(rows.rows[0]?.sources ?? []) === key(requested ?? [])
}

type SourceRow = { id: string; version_id: string; current_version_id: string | null }

export async function authorizeGeneratedSources(db: LineageDb, tenant: string, actor: WriteActor | undefined,
  requested: readonly GeneratedSource[] | undefined): Promise<readonly SourceRow[]> {
  if (requested === undefined || requested.length === 0) return []
  let sources: readonly SourceRow[]
  if (actor === undefined) throw new EngineError("forbidden", 403, "Sources require authenticated write authority")
  if (actor.delegation !== undefined && !actor.delegation.actions.includes("read")) {
    throw new EngineError("forbidden", 403, "Sources require delegated read authority")
  }
  const refs = [...new Map(requested.map(r => [JSON.stringify([r.entry_id, r.version_id]), r])).values()]
  const params: unknown[] = [tenant, JSON.stringify(refs)]
  const access = sourceAccessSql(params, { principalId: actor.principalId,
    ...(actor.delegation === undefined ? {} : { grantId: actor.delegation.grantId, spaceIds: actor.delegation.spaceIds, mode: "owner" }),
    ...(actor.entryDelegation === undefined ? {} : { grantId: actor.entryDelegation.grantId, spaceIds: [actor.entryDelegation.spaceId], mode: "owner" }),
    ...(actor.agentPrincipalId === undefined ? {} : { grantId: actor.agentPrincipalId }),
    ...(actor.apiKey?.spaceIds === undefined ? {} : { spaceIds: actor.apiKey.spaceIds }) })
  try {
    sources = (await db.query<SourceRow>(`SELECT a.id, source_version.id AS version_id, source_entry.current_version_id
      FROM jsonb_to_recordset($2::jsonb) requested(entry_id text, version_id text)
      JOIN entries source_entry ON source_entry.id = requested.entry_id AND source_entry.tenant = $1
      JOIN versions source_version ON source_version.id = requested.version_id AND source_version.entry_id = source_entry.id
      JOIN artifacts a ON a.kind = 'capture' AND a.version_id = source_version.id AND a.tenant = $1
      WHERE source_entry.deleted = FALSE AND source_entry.tier = 'knowledge' AND source_version.index_state = 'indexed'
        AND ${access} ORDER BY source_entry.id, source_version.id FOR SHARE OF source_entry NOWAIT`, params)).rows
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "55P03") {
      throw new EngineError("conflict", 409, "A source changed during this write; retry")
    }
    throw error
  }
  if (sources.length !== refs.length) throw new EngineError("not_found", 404, "Source version not found")
  return sources
}

/** Runs before commit; source row locks serialize current-version changes with edge insertion. */
export async function recordGeneratedSources(db: LineageDb, input: {
  readonly tenant: string; readonly entryId: string; readonly versionId: string; readonly contentHash: string
  readonly sources?: readonly GeneratedSource[]; readonly actor?: WriteActor; readonly replayVersionId?: string
}): Promise<void> {
  let sources: readonly SourceRow[]
  if (input.replayVersionId !== undefined) {
    // Accepted and reverted snapshots retain their established graph, including stale or deleted evidence. Public reads
    // still reauthorize references, and no new caller-supplied IDs enter.
    // A DISTINCT read of sources cannot take row locks directly. Lock the source entries in a stable order first, then
    // read their current versions; otherwise the source publish trigger would miss this uncommitted new edge.
    try {
      await db.query(`SELECT e.id FROM entries e WHERE e.tenant = $1 AND e.id IN (
        SELECT a.entry_id FROM artifacts g
        JOIN artifact_derivations d ON d.output_artifact_id = g.id AND d.relation = 'generated_from'
        JOIN artifacts a ON a.id = d.input_artifact_id
        WHERE g.kind = 'generated' AND g.tenant = $1 AND g.entry_id = $2 AND g.version_id = $3
      ) ORDER BY e.id FOR SHARE OF e NOWAIT`, [input.tenant, input.entryId, input.replayVersionId])
    } catch (error) {
      if (typeof error === "object" && error !== null && "code" in error && error.code === "55P03") {
        throw new EngineError("conflict", 409, "A source changed during this write; retry")
      }
      throw error
    }
    sources = (await db.query<SourceRow>(`SELECT DISTINCT a.id, a.version_id, e.current_version_id
      FROM artifacts g JOIN artifact_derivations d ON d.output_artifact_id = g.id AND d.relation = 'generated_from'
      JOIN artifacts a ON a.id = d.input_artifact_id LEFT JOIN entries e ON e.id = a.entry_id
      WHERE g.kind = 'generated' AND g.tenant = $1 AND g.entry_id = $2 AND g.version_id = $3`,
    [input.tenant, input.entryId, input.replayVersionId])).rows
  } else {
    if (input.sources === undefined || input.sources.length === 0) return
    sources = await authorizeGeneratedSources(db, input.tenant, input.actor, input.sources)
  }
  if (sources.length === 0) return
  const runId = await beginRun(db, { tenant: input.tenant, entryId: input.entryId, versionId: input.versionId,
    attempt: 0, operation: "capture", inputHash: hashParts(sources.map(s => s.id).sort()),
    processor: { name: "mirabase-generated-sources", version: "1" } })
  const artifactId = await recordArtifact(db, { tenant: input.tenant, entryId: input.entryId, versionId: input.versionId,
    kind: "generated", boundary: "l2_semantic", sourceTable: "versions", sourceId: input.versionId,
    contentHash: input.contentHash, runId })
  await recordDerivations(db, sources.map(source => ({ runId, inputArtifactId: parseProcessingArtifactId(source.id),
    outputArtifactId: artifactId, relation: "generated_from" })))
  if (sources.some(s => s.current_version_id !== null && s.current_version_id !== s.version_id)) {
    await db.query(`INSERT INTO artifact_invalidations (id, artifact_id, reason_code)
      VALUES ('inv_' || md5($1 || ':source_version_changed'), $1, 'source_version_changed') ON CONFLICT (id) DO NOTHING`, [artifactId])
  }
  await succeedRun(db, runId, [input.contentHash])
}
