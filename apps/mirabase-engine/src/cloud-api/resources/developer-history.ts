import type { Engine } from "../../engine.js"
import { recordAccessEvent } from "../../access/access-events.js"
import type { AuthContext } from "../../access/auth/index.js"
import { readLineage, type Lineage } from "../lineage.js"
import { diffVersions, type VersionDiff } from "../version-diff.js"
import type { DeveloperEntry } from "./developer-entry.js"
import { assertOnlyQuery, parseDeveloperPage, queryError, singleQuery, type RawQuery } from "./developer-page.js"

/**
 * Read parameters for version diff and lineage. By-id and by-path routes share one handler; the by-path routes remove
 * `path` first. A branch has its own `diff`, so `branch` here is 422.
 */
/** Query keys of diff and lineage; the by-path routes accept `path` as well. */
export const DIFF_QUERY = ["from", "to"] as const
export const LINEAGE_QUERY = ["limit", "cursor"] as const

export function rejectBranch(raw: RawQuery): void {
  if (raw["branch"] !== undefined) throw queryError("a branch has its own diff; use GET .../branches/{branch_id}/diff", "branch")
}

/**
 * Version ids follow the length rule of `parseCloudResourceId`; that function's field names are a closed set that does
 * not include these two parameters.
 */
function versionQuery(raw: RawQuery, key: "from" | "to"): string | undefined {
  const value = singleQuery(raw, key)
  if (value === undefined) return undefined
  if (value.length === 0 || value.length > 256) throw queryError(`${key} must be between 1 and 256 characters`, key)
  return value
}

export async function entryDiff(engine: Engine, auth: AuthContext, entry: DeveloperEntry, raw: RawQuery): Promise<VersionDiff> {
  rejectBranch(raw)
  assertOnlyQuery(raw, DIFF_QUERY)
  const from = versionQuery(raw, "from")
  if (from === undefined) throw queryError("from is required", "from")
  return diffVersions(engine, auth, entry, { from, to: versionQuery(raw, "to") })
}

export async function entryLineage(engine: Engine, auth: AuthContext, entry: DeveloperEntry, raw: RawQuery): Promise<Lineage> {
  rejectBranch(raw)
  assertOnlyQuery(raw, LINEAGE_QUERY)
  const lineage = await readLineage(engine.db, auth, entry.id, parseDeveloperPage(raw))
  await recordAccessEvent(engine.db, auth, {
    action: "entry.lineage", resourceKind: "entry", resourceId: entry.id, versionId: entry.latest_version_id, spaceId: entry.space_id,
  })
  return lineage
}
