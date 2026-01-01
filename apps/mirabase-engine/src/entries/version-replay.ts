import type { Queryable } from "@mirabase/database"
import { EngineError } from "../engine-error.js"
import { newId } from "../ids.js"
import type { CaptureInput, PreparedVersion } from "./entry-version.js"

/** Called only after locking and authorizing the Entry. Original bytes remain shared. */
export async function prepareVersionReplay(db: Queryable, entryId: string, versionId: string): Promise<{
  readonly prepared: PreparedVersion
  readonly provenance: Record<string, unknown>
}> {
  const row = (await db.query<{
    kind: Exclude<CaptureInput["kind"], "object" | "native-note" | "bytes">
    l0_path: string | null; object_ref: string | null; meta: Record<string, unknown>; provenance: Record<string, unknown>
    content_sha256: string | null; content_hash: string | null
  }>(`SELECT c.kind, c.l0_path, c.object_ref, c.meta, c.provenance, v.content_sha256, a.content_hash
    FROM versions v JOIN captures c ON c.version_id = v.id
    LEFT JOIN artifacts a ON a.source_table = 'captures' AND a.source_id = c.id AND a.kind = 'capture'
    WHERE v.entry_id = $1 AND v.id = $2`, [entryId, versionId])).rows[0]
  if (row === undefined) throw new EngineError("not_found", 404, "Version not found")
  return {
    provenance: row.provenance,
    prepared: {
      id: newId("ver"), inputKind: row.kind,
      ...(row.content_sha256 === null ? {} : { contentSha256: row.content_sha256 }),
      capture: { captureId: newId("cap"), kind: row.kind, meta: row.meta, ownsOrigin: false,
        ...(row.content_hash === null ? {} : { contentHash: row.content_hash }),
        origin: row.l0_path === null ? { location: "object", objectRef: row.object_ref! } : { location: "l0", l0Path: row.l0_path },
      },
    },
  }
}

/**
 * Strips provenance keys that describe the source version's own history. A replayed version is not a copy, a merge or
 * an accepted proposal; carrying `lineage` over would report a rollback of a copy as `copy`.
 */
export function replayProvenance(provenance: Readonly<Record<string, unknown>>): Record<string, unknown> {
  // The session is dropped too: the replayed version was not written by that session. So is the record of how the
  // source's bytes were written (`edit`): each replay says how its own bytes came to be.
  const { lineage: _lineage, accepted_proposal_id: _acceptedProposal, sessionId: _session, edit: _edit, ...rest } = provenance
  return rest
}
