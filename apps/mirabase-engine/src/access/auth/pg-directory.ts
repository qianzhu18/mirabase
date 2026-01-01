import type { Queryable } from "@mirabase/database"
import { runAcrossAllTenants } from "@mirabase/database"

import { API_KEY_ISSUER } from "./api-key.js"
import {
  DirectoryPrincipalSchema,
  type DirectoryPrincipal,
  type PrincipalDirectory,
  type VerifiedExternalIdentity,
} from "./model.js"

/**
 * Production implementation of the directory: the identity graph is stored in PostgreSQL (migration 0029).
 */

type DirectoryRow = {
  readonly principal_id: string
  readonly tenant_id: string
  readonly roles: readonly string[]
  readonly entitlements: readonly string[]
  readonly capabilities: readonly string[]
}

// Located by the (issuer, subject) primary key. The subject alone is not an identity: different IdPs issue the same
// subject to different people, and a lookup by subject only would cross tenants.
export const FIND_PRINCIPAL_SQL = `
SELECT p.id AS principal_id,
       p.tenant AS tenant_id,
       p.roles,
       p.entitlements,
       p.capabilities
  FROM principal_identities i
  JOIN principals p ON p.id = i.principal_id
 WHERE i.issuer = $1 AND i.subject = $2
`

// An API-key identity (`issuer` is `API_KEY_ISSUER`, `subject` the key id) also requires the key to be live in this same
// statement. `FIND_API_KEY_SQL` checked liveness a statement earlier, in another snapshot; a role
// change that revokes the key and changes the principal's roles can commit in between, and the request would then run
// with the new roles on a key that is already revoked. With the check here both facts come from one snapshot: either
// the key is live and the roles are the old ones, or the key is revoked and the lookup finds nothing (401). The
// principal_identities row of a revoked key is not deleted, so the join alone does not decide it. OIDC identities keep
// `FIND_PRINCIPAL_SQL` byte for byte.
export const FIND_KEY_PRINCIPAL_SQL = `
SELECT p.id AS principal_id,
       p.tenant AS tenant_id,
       p.roles,
       p.entitlements,
       p.capabilities
  FROM principal_identities i
  JOIN principals p ON p.id = i.principal_id
  JOIN api_keys k ON k.tenant = p.tenant AND k.id = i.subject AND k.principal_id = p.id
 WHERE i.issuer = $1 AND i.subject = $2
   AND k.revoked_at IS NULL
   AND (k.expires_at IS NULL OR k.expires_at > clock_timestamp())
`

export function createPgPrincipalDirectory(db: Queryable): PrincipalDirectory {
  return Object.freeze({
    async findPrincipal(
      identity: VerifiedExternalIdentity,
    ): Promise<DirectoryPrincipal | undefined> {
      // The directory lookup must cross tenants: `principals` and `principal_identities` have RLS enabled, and this
      // query is the one that finds out the tenant.
      //
      // This does not open the gate: the query locates by the `(issuer, subject)` primary key, and both values come
      // from a JWT whose signature is verified. Every later statement runs under the tenant that
      // `authenticateCloudRequest` narrows to.
      const result = await runAcrossAllTenants("principal-directory-lookup", () =>
        db.query<DirectoryRow>(
          identity.issuer === API_KEY_ISSUER ? FIND_KEY_PRINCIPAL_SQL : FIND_PRINCIPAL_SQL, [identity.issuer, identity.subject],
        ),
      )
      const row = result.rows[0]
      // A missing row returns `undefined`, which `resolveAuthContext` turns into a 401. Do not invent a default tenant
      // or capability.
      if (row === undefined) return undefined

      // Uses `parse`, not `safeParse`: the CHECK constraints of migration 0029 reject invalid values on write, so a
      // parse failure means the directory data was corrupted past the constraints. That is an operational fault (500
      // and a log line), not an unauthenticated request (401).
      return DirectoryPrincipalSchema.parse({
        principal_id: row.principal_id,
        tenant_id: row.tenant_id,
        roles: [...row.roles],
        entitlements: [...row.entitlements],
        capabilities: [...row.capabilities],
      })
    },
  })
}
