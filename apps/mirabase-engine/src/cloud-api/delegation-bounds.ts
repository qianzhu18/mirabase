import { EngineError } from "../engine-error.js"
import type { AuthContext } from "../access/auth/index.js"
import { authSpaceBound } from "../access/space-access.js"

/**
 * Space bounds of a delegated principal on the authoritative routes (defense in depth).
 *
 * Delegated tokens normally arrive through `/mcp` (read-only `GET /v1/memory/context` is the exception), where
 * `delegationAllowsParsedCall` checks first. Governance commands such as Space rename, purge and relocate are checked
 * again here at the command entry, because the commands themselves only require the owner. Out of bounds and not found
 * give the same answer, so existence cannot be probed.
 */
export function assertDelegatedSpaces(auth: AuthContext, spaceIds: readonly string[]): void {
  const bound = authSpaceBound(auth)
  if (bound === undefined) return
  if (spaceIds.every((spaceId) => bound.includes(spaceId))) return
  throw new EngineError("not_found", 404, "Space not found")
}

/** A delegation bound to fixed Spaces cannot create a Space that is not in its grant. */
export function assertNotDelegated(auth: AuthContext, action: string): void {
  if (authSpaceBound(auth) === undefined) return
  throw new EngineError("forbidden", 403, `delegated access cannot ${action}`)
}

/** A key narrowed to Spaces cannot use account-level or tenant-level operations: they have no Space to narrow to. */
export function assertNotSpaceBoundKey(auth: AuthContext, action: string): void {
  // The same holds for a key with a metadata scope. The route allowlist (`key-metadata-scope.ts`) is the first check;
  // this is the second, in case the middleware did not resolve an identity.
  if (auth.api_key?.metadata_scope !== undefined) {
    throw new EngineError("forbidden", 403, `an API key with a metadata scope cannot ${action}`)
  }
  if (auth.api_key?.allowed_space_ids === undefined) return
  throw new EngineError("forbidden", 403, `a Space-bound API key cannot ${action}`)
}

/**
 * Background jobs keep writing as the persisted principal and cannot be stopped by revoking the key that started them,
 * so no API key may use these operations.
 * Always 403, narrowed or not: revocation means the same for every key.
 */
export function assertNotApiKey(auth: AuthContext, action: string): void {
  if (auth.api_key === undefined) return
  throw new EngineError("forbidden", 403, `an API key cannot ${action}`)
}
