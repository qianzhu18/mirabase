import type { Queryable } from "@mirabase/database"

import { developerAccountBlockedSql } from "../../developer-api/account-state.js"
import { EngineError } from "../../engine-error.js"
import { CapabilitySchema, PrincipalIdSchema, TenantIdSchema, type AuthContext, type Capability } from "../../access/auth/index.js"
import type { TreeJobRow } from "../../tree-jobs/store.js"

type PrincipalRow = {
  readonly roles: readonly string[]
  readonly entitlements: readonly string[]
  readonly capabilities: readonly string[]
}

type KeyRow = { readonly capabilities: readonly string[]; readonly allowed_space_ids: readonly string[] | null; readonly metadata_scope: unknown }

function capabilitiesOf(values: readonly string[]): readonly Capability[] {
  return [...new Set(values.flatMap((value) => {
    const parsed = CapabilitySchema.safeParse(value)
    return parsed.success ? [parsed.data] : []
  }))]
}

/**
 * Builds the identity for running one chunk. A job stores only the initiating principal and key id; roles, capabilities
 * and key narrowing are read from the directory for every chunk, so revocation takes effect on async jobs as fast as on
 * requests. Key revocation is not checked here: `beginEntryWriteAuthority` reads the key `FOR SHARE`, and a revoked key
 * fails that chunk with 401 `unauthorized`. As in `resolveAuthContext`, effective capabilities are the intersection of
 * the principal's and the key's.
 *
 * A missing principal is 404: the foreign key cascade deletes its jobs too, so this is seen only in the short gap
 * between the two.
 *
 * A suspended or rejected developer account is 401, the same rule as `FIND_API_KEY_SQL` and console sessions on the
 * request path. It is checked whether or not a key started the job: a job without a key (console session) never reaches
 * `lockLiveApiKey`.
 */
export async function jobAuth(
  db: Queryable,
  job: Pick<TreeJobRow, "tenant" | "principal_id" | "key_id">,
  options: {
    /**
     * Skip the suspension check: for work the service owes the account holder whatever the account's state, such as
     * erasing what was forgotten once the retention passes (`forgotten-retention.ts`). Never for work a caller started.
     */
    readonly evenIfSuspended?: boolean
  } = {},
): Promise<AuthContext> {
  if (options.evenIfSuspended !== true) {
    const suspended = await db.query(
      `SELECT 1 WHERE ${developerAccountBlockedSql("$1")}`,
      [job.tenant],
    )
    if (suspended.rows.length > 0) throw new EngineError("unauthorized", 401, "the developer account that started this job is suspended")
  }
  const principal = (await db.query<PrincipalRow>(
    "SELECT roles, entitlements, capabilities FROM principals WHERE tenant = $1 AND id = $2",
    [job.tenant, job.principal_id],
  )).rows[0]
  if (principal === undefined) throw new EngineError("not_found", 404, "the principal that started this job no longer exists")
  const key = job.key_id === null ? undefined : (await db.query<KeyRow>(
    "SELECT capabilities, allowed_space_ids, metadata_scope FROM api_keys WHERE tenant = $1 AND id = $2 AND principal_id = $3",
    [job.tenant, job.key_id, job.principal_id],
  )).rows[0]
  if (job.key_id !== null && key === undefined) throw new EngineError("unauthorized", 401, "the API key that started this job no longer exists")
  // A key with a metadata scope cannot create jobs (the routes are not on its allowlist, see `key-metadata-scope.ts`).
  // Reaching this point means a path was missed. A job writes files in chunks with no per-label check, so stop rather
  // than run with the scope.
  if (key !== undefined && key.metadata_scope !== null) throw new EngineError("forbidden", 403, "a key with a metadata scope cannot run background jobs")
  const capabilities = capabilitiesOf(principal.capabilities)
  // Jobs are always started through the developer API, so the read root is narrowed by identity as for requests.
  return Object.freeze({
    path_scoped: true as const,
    principal_id: PrincipalIdSchema.parse(job.principal_id),
    tenant_id: TenantIdSchema.parse(job.tenant),
    roles: Object.freeze([...new Set(principal.roles)]),
    entitlements: Object.freeze([...new Set(principal.entitlements)]),
    capabilities: Object.freeze(key === undefined ? capabilities
      : capabilities.filter((capability) => key.capabilities.includes(capability))),
    ...(job.key_id === null || key === undefined ? {} : {
      api_key: Object.freeze({
        key_id: job.key_id,
        ...(key.allowed_space_ids === null ? {} : { allowed_space_ids: Object.freeze([...key.allowed_space_ids]) }),
      }),
    }),
  })
}
