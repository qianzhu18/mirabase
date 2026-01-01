import type { Db } from "@mirabase/database"

import { ensureConcurrentIndex } from "../migrations/steps.js"

/**
 * Indexes for `GET /v2/audit/events` and the 365-day retention sweep; developer API only.
 *
 * They are not in migration 0088 because migrations also run on databases without the developer API, where these indexes have no reader
 * yet would be maintained on a hot write table. `developer-bootstrap` calls this before opening a tenant, so the
 * indexes exist before the first key, while the table is nearly empty. Safe to rerun: valid indexes are skipped and
 * INVALID ones left by a failed concurrent build are rebuilt.
 */
const DEVELOPER_AUDIT_INDEXES = [
  ["access_events_audit_ix", `
CREATE INDEX CONCURRENTLY access_events_audit_ix
  ON access_events (tenant, created_at DESC, id DESC);
`],
  // The other half of `?key_id=`: governance actions others performed on this key.
  ["access_events_audit_key_target_ix", `
CREATE INDEX CONCURRENTLY access_events_audit_key_target_ix
  ON access_events (tenant, resource_id, created_at DESC, id DESC) WHERE resource_kind = 'api_key';
`],
  // The retention sweep reads the oldest rows across tenants by time.
  ["access_events_retention_ix", `
CREATE INDEX CONCURRENTLY access_events_retention_ix ON access_events (created_at);
`],
] as const

export const DEVELOPER_AUDIT_INDEX_NAMES: readonly string[] = DEVELOPER_AUDIT_INDEXES.map(([name]) => name)

export async function ensureDeveloperAuditIndexes(db: Db): Promise<void> {
  for (const [name, sql] of DEVELOPER_AUDIT_INDEXES) await ensureConcurrentIndex(db, name, sql)
}
