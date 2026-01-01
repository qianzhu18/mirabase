import type { AuthContext } from "./index.js"

/** Role of a person in the team. */
export type TeamRole = "owner" | "admin" | "member"

/**
 * Console session, recognized from the hosted console's cookie and placed in the request context. Open code reads only
 * whether the request came in with a session and these fields; sessions are read and written by the hosted modules.
 */
export type ConsoleSession = {
  readonly sessionId: string
  readonly accountId: string
  readonly tenant: string
  readonly termsVersion: string | null
  /** Role of this person in the team. In a tenant with a single account row, that row is `owner`. */
  readonly role: TeamRole
  /**
   * The team is still pending approval, read from the owner's row like the key check. The session gate then allows only
   * `PENDING_SESSION_ROUTES`. A rejected team has no session at all.
   */
  readonly awaitingApproval: boolean
  /**
   * The session identity is the account row's own principal. Roles and capabilities come from the directory; there is
   * no intersection with a key.
   */
  readonly auth: AuthContext
}
