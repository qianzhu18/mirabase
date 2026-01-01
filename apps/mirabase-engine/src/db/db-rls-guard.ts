/**
 * Startup check that row-level security is actually enforced for the connecting role, not merely defined.
 *
 * Migration 0031 only guarantees the policies exist. Whether they apply depends on the role: a superuser bypasses RLS
 * even with `FORCE ROW LEVEL SECURITY`, the BYPASSRLS attribute does the same and can be inherited, and `FORCE` can be
 * undone with `ALTER TABLE … NO FORCE`. In each case every query succeeds without an error or a log line and only the
 * isolation is gone, so it has to be verified at startup.
 *
 * `row_security_active()` answers exactly "is row security in effect for this role on this table now" and covers
 * superuser, BYPASSRLS, owner exemption and `row_security = off`. Do not replace it with hand-written checks on
 * `pg_roles`.
 */

import type { Queryable } from "@mirabase/database"

/** Probe table. `entries` is the root of all tenant data. */
const PROBE_TABLE = "entries"

export class RowLevelSecurityInactiveError extends Error {
  override readonly name = "RowLevelSecurityInactiveError"
  constructor(readonly role: string, readonly superuser: boolean, readonly bypassRls: boolean) {
    super(
      `database role ${JSON.stringify(role)} is not subject to row-level security`
        + ` (superuser=${superuser}, bypassrls=${bypassRls}): `
        + `the tenant isolation policies that migration 0031 created on ${PROBE_TABLE} do not apply to it.\n`
        + "tenant isolation would then depend on every SQL statement filtering by tenant itself.\n"
        + "fix: point MIRABASE_DATABASE_URL at a NOSUPERUSER NOBYPASSRLS role"
        + " (it may own the tables: the migrations set FORCE ROW LEVEL SECURITY on each one)",
    )
  }
}

type ProbeRow = {
  readonly active: boolean
  readonly role: string
  readonly superuser: boolean
  readonly bypass_rls: boolean
}

/** Reports whether row security is in effect for `entries` on this connection. */
export async function probeRowLevelSecurity(queryable: Queryable): Promise<ProbeRow> {
  // `'x'::regclass` resolves through search_path, so it sees only the current schema. `superuser` and `bypassrls` only
  // make the error message specific; the decision uses `active` alone.
  const result = await queryable.query<ProbeRow>(
    `SELECT row_security_active($1::regclass) AS active,
            current_user::text AS role,
            (SELECT r.rolsuper FROM pg_roles r WHERE r.rolname = current_user) AS superuser,
            (SELECT r.rolbypassrls FROM pg_roles r WHERE r.rolname = current_user) AS bypass_rls`,
    [PROBE_TABLE],
  )
  const row = result.rows[0]
  if (row === undefined) throw new Error("the row_security_active probe returned no rows")
  return row
}

/**
 * Throws when row security is not in effect, so the service does not start. Degrading silently here would remove tenant
 * isolation.
 */
export async function assertRowLevelSecurityActive(queryable: Queryable): Promise<void> {
  const probe = await probeRowLevelSecurity(queryable)
  if (probe.active) return
  throw new RowLevelSecurityInactiveError(probe.role, probe.superuser, probe.bypass_rls)
}
