/**
 * Migrations run as a separate deployment step (entry point `src/migrate.ts`), not when the database is opened: several
 * nodes starting together would otherwise migrate concurrently.
 *
 * The run holds a session-level `pg_advisory_lock`. A transaction-level lock is released at the first COMMIT, and the
 * runner commits many times and builds indexes outside transactions. A session lock requires the whole run on one
 * backend connection, so migrations need a direct connection: a transaction-mode pooler would lose the lock or leak it
 * on a pooled connection. `assertLockHeld` detects that misconfiguration.
 */

import { advisoryLockKey } from "../db/advisory-lock.js"
import type { PgConnectionConfig } from "../db/db-config.js"
import { MIGRATION_LOCK_TIMEOUT_MS } from "../db/db-config.js"
import { connectPgClient, createClientDb } from "../db/db-pg.js"
import type { Db, Queryable } from "../db/db-contract.js"

import { CHUNK_LEXEMES_TABLE, CHUNK_LEXEME_SECRET_TABLE, CHUNK_LEXEME_SPACES_TABLE } from "./chunk-lexemes-schema.js"
import type { SchemaEdition } from "./edition.js"
import { MIGRATION_LEDGER_TABLE } from "./ledger.js"
import { schemaBuild, schemaEdition } from "./registry.js"
import { runMigrations } from "./runner.js"
import type { MigrationRun } from "./runner.js"
import type { MigrationMode } from "./types.js"

/**
 * Lock key. Session-level and transaction-level advisory locks share one key space, so this key must not collide with
 * the keys in `advisory-lock.ts`. It uses the same 60-bit hash; a collision only makes two unrelated operations wait on
 * each other.
 */
const MIGRATION_LOCK_PARTS = ["mirabase", "schema-migrations"] as const
/** Tables the runtime role may only SELECT; only migrations write them. */
export const RUNTIME_READ_ONLY_TABLES = [CHUNK_LEXEME_SECRET_TABLE] as const
/**
 * Tables the runtime role may not UPDATE (SELECT, INSERT and DELETE are granted): the Space ordinals of the lexeme side
 * table (migration 0128). An update could make two Spaces share an ordinal, which is the high half of the key and the
 * cross-Space isolation boundary, or break existing keys. DELETE remains for tenant deletion; a restrictive policy on
 * the table narrows it to tenants with no entries left.
 */
export const RUNTIME_NO_UPDATE_TABLES = [CHUNK_LEXEME_SPACES_TABLE] as const
/** Tables on which the runtime role also has MAINTAIN (can VACUUM). */
export const RUNTIME_MAINTAIN_TABLES = [CHUNK_LEXEMES_TABLE] as const

export type RuntimeDatabasePrivilegeErrorReason =
  | "runtime_database_mismatch"
  | "runtime_role_missing"
  | "runtime_role_cannot_login"
  | "runtime_role_is_superuser"
  | "runtime_role_bypasses_rls"
  | "runtime_role_has_memberships"
  | "runtime_role_is_migration_owner"
  | "schema_missing"
  | "foreign_schema_owner"
  | "foreign_object_owner"
  | "security_definer_routine_forbidden"
  | "effective_privileges_outside_contract"

/**
 * Privilege reconciliation failure must block the deployment. The reason is a stable field so that the deployer does
 * not have to parse database messages.
 */
export class RuntimeDatabasePrivilegeError extends Error {
  override readonly name = "RuntimeDatabasePrivilegeError"

  constructor(
    readonly reason: RuntimeDatabasePrivilegeErrorReason,
    readonly detail?: string,
  ) {
    super(`runtime database privilege reconciliation failed: ${reason}${detail === undefined ? "" : ` (${detail})`}`)
  }
}

export function migrationLockKey(): string {
  return advisoryLockKey(MIGRATION_LOCK_PARTS)
}

export class MigrationLockSessionError extends Error {
  override readonly name = "MigrationLockSessionError"

  constructor(readonly phase: "acquired" | "released") {
    super(
      phase === "acquired"
        ? "the migration connection is not a real session: the session-level advisory lock just taken is already gone. "
          + "the usual cause is a migration URL that points at a transaction-mode pooler (Supavisor / PgBouncer), "
          + "where each statement may run on a different backend. Use the direct address"
        : "the session-level advisory lock was gone when the migrations finished: it was released part-way"
          + " (typically pg_advisory_xact_lock was used by mistake and the first COMMIT released it). "
          + "this run was not protected against concurrent migration; check how the lock is taken",
    )
  }
}

/**
 * Asserts that this connection holds, or no longer holds, the migration lock.
 *
 * `pid = pg_backend_pid()` restricts the check to this session. `objsubid = 1` is the single-bigint form (the two-int4
 * form is 2); `classid` and `objid` are the high and low halves of the 64-bit key.
 */
export async function assertLockHeld(queryable: Queryable, phase: "acquired" | "released"): Promise<void> {
  const result = await queryable.query<{ readonly held: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM pg_locks
        WHERE locktype = 'advisory' AND granted
          AND pid = pg_backend_pid()
          AND objsubid = 1
          AND ((classid::bigint << 32) | objid::bigint) = $1::bigint
     ) AS held`,
    [migrationLockKey()],
  )
  if (result.rows[0]?.held !== true) throw new MigrationLockSessionError(phase)
}

/**
 * Runs `work` while holding the session-level migration lock. `db` must be pinned to one connection; a pooled `Db` is
 * caught by `assertLockHeld`.
 *
 * The check after acquiring proves this is a real session. The check after `work()` proves the lock was not released
 * midway, which only shows after several committed transactions.
 */
export async function withMigrationLock<T>(db: Db, work: () => Promise<T>): Promise<T> {
  const key = migrationLockKey()
  // No lock_timeout while acquiring: when another node is migrating, this one must wait.
  await db.query("SELECT pg_advisory_lock($1::bigint)", [key])
  try {
    await assertLockHeld(db, "acquired")
    // Set only after the lock is held: DDL needs ACCESS EXCLUSIVE, and queueing behind a long query would block every
    // read and write behind it. A failed migration that is rerun is preferable.
    await db.query("SELECT set_config('lock_timeout', $1, false)", [String(MIGRATION_LOCK_TIMEOUT_MS)])
    const result = await work()
    await assertLockHeld(db, "released")
    return result
  } finally {
    await db.query("SELECT pg_advisory_unlock($1::bigint)", [key])
  }
}

type ConnectedRuntimeIdentity = {
  readonly role: string
  readonly database: string
}

/**
 * Reads the identity from a real runtime connection instead of parsing the user name in the URL: a pooler user name is
 * not necessarily the database role.
 */
async function connectedRuntimeIdentity(config: PgConnectionConfig): Promise<ConnectedRuntimeIdentity> {
  const client = await connectPgClient(config)
  try {
    const result = await client.query<{ readonly role: string; readonly database: string }>(
      "SELECT current_user AS role, current_database() AS database",
    )
    const identity = result.rows[0]
    if (identity === undefined) {
      throw new RuntimeDatabasePrivilegeError("runtime_role_missing")
    }
    return identity
  } finally {
    await client.end()
  }
}

/**
 * The routine-by-routine execution contract for SECURITY DEFINER routines: name -> identity arguments
 * (`pg_get_function_identity_arguments`). It comes from the installed edition (`schemaBuild()` in `registry.ts`), read
 * at each use: the open-source build has none, so any SECURITY DEFINER routine in its schema is refused. In the hosted
 * build only the prepaid-token ledger has any: its rows must stay consistent (append-only, lots derived from entries,
 * nothing taken that a lot does not hold, payment records archived on teardown) even against a runtime session that
 * sets its own transaction settings, so the runtime role reads those tables and writes them only through these
 * routines.
 */
export function definerRoutineContract(): Readonly<Record<string, string>> {
  return schemaBuild().definerRoutines
}

/** Argument types for GRANT/REVOKE, derived from the contract's identity arguments (`p_tenant text` -> `text`). */
function definerRoutineTypes(): Readonly<Record<string, string>> {
  return Object.fromEntries(
    Object.entries(definerRoutineContract()).map(([name, args]) => [
      name, args.split(",").map((arg) => arg.trim().split(/\s+/u).slice(1).join(" ")).join(", "),
    ]),
  )
}

/** Tables the runtime role may only SELECT (written by the contracted routines). */
export function definerGuardedTables(): readonly string[] {
  return schemaBuild().definerGuardedTables
}

/**
 * Tables only the migration command writes: the ledger, and what the edition adds (`SchemaBuild.migrationOwnedTables`).
 * The runtime role reads them and nothing else.
 */
export function migrationOwnedTables(): readonly string[] {
  return [MIGRATION_LEDGER_TABLE, ...schemaBuild().migrationOwnedTables]
}

async function existingTables(queryable: Queryable, schema: string, names: readonly string[]): Promise<readonly string[]> {
  const result = await queryable.query<{ readonly relname: string }>(
    `SELECT class.relname FROM pg_class AS class JOIN pg_namespace AS namespace ON namespace.oid = class.relnamespace
      WHERE namespace.nspname = $1 AND class.relkind IN ('r', 'p') AND class.relname = ANY($2::text[]) ORDER BY class.relname`,
    [schema, [...names]],
  )
  return result.rows.map((row) => row.relname)
}

async function quotedIdentifier(queryable: Queryable, identifier: string): Promise<string> {
  const result = await queryable.query<{ readonly quoted: string }>(
    "SELECT quote_ident($1::text) AS quoted",
    [identifier],
  )
  const quoted = result.rows[0]?.quoted
  if (quoted === undefined) throw new RuntimeDatabasePrivilegeError("schema_missing")
  return quoted
}

type RuntimeRoleRow = {
  readonly can_login: boolean
  readonly is_superuser: boolean
  readonly bypasses_rls: boolean
}

type MigrationIdentityRow = {
  readonly schema_name: string | null
  readonly migration_role: string
  readonly database: string
}

/**
 * Reconciles the runtime privileges of the current migration schema to the fixed contract.
 *
 * The caller must hold the session-level migration lock. Catalog checks, grants on existing objects, default privileges
 * and the final verification run in one transaction; any owner or effective privilege beyond the contract rolls it
 * back.
 */
export async function reconcileRuntimeDatabasePrivileges(
  db: Db,
  runtimeRole: string,
  runtimeDatabase?: string,
): Promise<void> {
  await assertLockHeld(db, "acquired")
  // Read once per reconciliation, from the edition installed in this process.
  const DEFINER_ROUTINE_CONTRACT = definerRoutineContract()
  const DEFINER_ROUTINE_BODY_SHA256 = schemaBuild().definerRoutineBodySha256
  const DEFINER_ROUTINE_TYPES = definerRoutineTypes()
  const DEFINER_GUARDED_TABLES = definerGuardedTables()
  const MIGRATION_OWNED_TABLES = migrationOwnedTables()
  await db.transaction(async (tx) => {
    const identityResult = await tx.query<MigrationIdentityRow>(
      "SELECT current_schema() AS schema_name, current_user AS migration_role, current_database() AS database",
    )
    const identity = identityResult.rows[0]
    if (identity === undefined || identity.schema_name === null) {
      throw new RuntimeDatabasePrivilegeError("schema_missing")
    }
    if (runtimeDatabase !== undefined && runtimeDatabase !== identity.database) {
      throw new RuntimeDatabasePrivilegeError(
        "runtime_database_mismatch",
        `migration=${identity.database}, runtime=${runtimeDatabase}`,
      )
    }
    if (runtimeRole === identity.migration_role) {
      throw new RuntimeDatabasePrivilegeError("runtime_role_is_migration_owner")
    }

    const roleResult = await tx.query<RuntimeRoleRow>(
      `SELECT rolcanlogin AS can_login, rolsuper AS is_superuser, rolbypassrls AS bypasses_rls
         FROM pg_roles
        WHERE rolname = $1`,
      [runtimeRole],
    )
    const role = roleResult.rows[0]
    if (role === undefined) throw new RuntimeDatabasePrivilegeError("runtime_role_missing")
    if (!role.can_login) throw new RuntimeDatabasePrivilegeError("runtime_role_cannot_login")
    if (role.is_superuser) throw new RuntimeDatabasePrivilegeError("runtime_role_is_superuser")
    if (role.bypasses_rls) throw new RuntimeDatabasePrivilegeError("runtime_role_bypasses_rls")

    // NOINHERIT only disables implicit privilege inheritance. It does not prevent SET ROLE,
    // including through a membership chain, so a dedicated runtime role must have no parent
    // memberships at all. Recursing here also catches an innocuous-looking bridge role whose
    // own parent is the migrator or another privileged role.
    const memberships = await tx.query<{ readonly role_name: string }>(
      `WITH RECURSIVE role_closure(role_oid, path) AS (
         SELECT membership.roleid, ARRAY[membership.member, membership.roleid]
           FROM pg_auth_members AS membership
           JOIN pg_roles AS runtime ON runtime.oid = membership.member
          WHERE runtime.rolname = $1
         UNION ALL
         SELECT membership.roleid, closure.path || membership.roleid
           FROM role_closure AS closure
           JOIN pg_auth_members AS membership ON membership.member = closure.role_oid
          WHERE NOT membership.roleid = ANY(closure.path)
       )
       SELECT DISTINCT parent.rolname AS role_name
         FROM role_closure AS closure
         JOIN pg_roles AS parent ON parent.oid = closure.role_oid
        ORDER BY parent.rolname`,
      [runtimeRole],
    )
    if (memberships.rows.length > 0) {
      throw new RuntimeDatabasePrivilegeError(
        "runtime_role_has_memberships",
        `roles=${memberships.rows.map((membership) => membership.role_name).join(",")}`,
      )
    }

    const schemaOwner = await tx.query<{ readonly owner: string }>(
      `SELECT owner.rolname AS owner
         FROM pg_namespace AS namespace
         JOIN pg_roles AS owner ON owner.oid = namespace.nspowner
        WHERE namespace.nspname = $1`,
      [identity.schema_name],
    )
    if (schemaOwner.rows[0] === undefined) throw new RuntimeDatabasePrivilegeError("schema_missing")
    if (schemaOwner.rows[0].owner !== identity.migration_role) {
      throw new RuntimeDatabasePrivilegeError(
        "foreign_schema_owner",
        `schema=${identity.schema_name}, owner=${schemaOwner.rows[0].owner}`,
      )
    }

    const foreignObjects = await tx.query<{ readonly object_name: string; readonly owner: string }>(
      `SELECT class.relname AS object_name, owner.rolname AS owner
         FROM pg_class AS class
         JOIN pg_namespace AS namespace ON namespace.oid = class.relnamespace
         JOIN pg_roles AS owner ON owner.oid = class.relowner
        WHERE namespace.nspname = $1
          AND class.relkind IN ('r', 'p', 'S', 'v', 'm', 'f')
          AND owner.rolname <> $2
        ORDER BY class.relname`,
      [identity.schema_name, identity.migration_role],
    )
    if (foreignObjects.rows.length > 0) {
      const first = foreignObjects.rows[0]
      throw new RuntimeDatabasePrivilegeError(
        "foreign_object_owner",
        `object=${first?.object_name ?? "unknown"}, owner=${first?.owner ?? "unknown"}`,
      )
    }
    // PostgreSQL grants routine EXECUTE to PUBLIC by default. A SECURITY DEFINER routine in the
    // managed schema can therefore turn a seemingly harmless call into owner authority. Deployment
    // fails closed on every such routine except the ones in the routine-by-routine execution contract
    // (`DEFINER_ROUTINE_CONTRACT`: today the prepaid-token ledger's three routines), and even those
    // only with their exact identity arguments and a pinned `search_path`. EXECUTE on them is revoked
    // from PUBLIC and granted to the runtime role alone below; no other routine is ever granted.
    const securityDefiners = await tx.query<{
      readonly object_name: string; readonly arguments: string; readonly config: readonly string[] | null
      readonly definer: boolean; readonly body_sha256: string
    }>(
      `SELECT procedure.proname AS object_name,
              pg_get_function_identity_arguments(procedure.oid) AS arguments,
              procedure.proconfig AS config,
              procedure.prosecdef AS definer,
              encode(sha256(convert_to(procedure.prosrc, 'UTF8')), 'hex') AS body_sha256
         FROM pg_proc AS procedure
         JOIN pg_namespace AS namespace ON namespace.oid = procedure.pronamespace
        WHERE namespace.nspname = $1
          AND (procedure.prosecdef OR procedure.proname = ANY($2::text[]))
        ORDER BY procedure.proname`,
      [identity.schema_name, Object.keys(DEFINER_ROUTINE_CONTRACT)],
    )
    const pinnedSearchPath = `search_path=pg_catalog, ${await quotedIdentifier(tx, identity.schema_name)}, pg_temp`
    const contracted: string[] = []
    for (const routine of securityDefiners.rows) {
      const allowed = DEFINER_ROUTINE_CONTRACT[routine.object_name]
      if (allowed === undefined || allowed !== routine.arguments) {
        throw new RuntimeDatabasePrivilegeError(
          "security_definer_routine_forbidden",
          `routine=${routine.object_name}`,
        )
      }
      // A contracted routine that lost SECURITY DEFINER, its pinned search_path or its exact body is drift.
      if (!routine.definer || routine.config === null || routine.config.length !== 1 || routine.config[0] !== pinnedSearchPath
        || routine.body_sha256 !== DEFINER_ROUTINE_BODY_SHA256[routine.object_name]) {
        throw new RuntimeDatabasePrivilegeError(
          "security_definer_routine_forbidden",
          `routine=${routine.object_name} drifted from its contract`,
        )
      }
      contracted.push(routine.object_name)
    }

    const foreignRoutines = await tx.query<{ readonly object_name: string; readonly owner: string }>(
      `SELECT procedure.proname AS object_name, owner.rolname AS owner
         FROM pg_proc AS procedure
         JOIN pg_namespace AS namespace ON namespace.oid = procedure.pronamespace
         JOIN pg_roles AS owner ON owner.oid = procedure.proowner
        WHERE namespace.nspname = $1
          AND owner.rolname <> $2
        ORDER BY procedure.proname`,
      [identity.schema_name, identity.migration_role],
    )
    if (foreignRoutines.rows.length > 0) {
      const first = foreignRoutines.rows[0]
      throw new RuntimeDatabasePrivilegeError(
        "foreign_object_owner",
        `routine=${first?.object_name ?? "unknown"}, owner=${first?.owner ?? "unknown"}`,
      )
    }

    // Identifiers come only from PostgreSQL's own `quote_ident`; role and schema names are never interpolated raw.
    const quotedSchema = await quotedIdentifier(tx, identity.schema_name)
    const quotedRuntimeRole = await quotedIdentifier(tx, runtimeRole)
    const quotedMigrationRole = await quotedIdentifier(tx, identity.migration_role)
    const ledgerTables = await existingTables(tx, identity.schema_name, MIGRATION_OWNED_TABLES)
    const businessTables = await tx.query<{ readonly qualified_names: string | null }>(
      `SELECT string_agg(format('%I.%I', namespace.nspname, class.relname), ', ' ORDER BY class.relname)
                AS qualified_names
         FROM pg_class AS class
         JOIN pg_namespace AS namespace ON namespace.oid = class.relnamespace
        WHERE namespace.nspname = $1
          AND class.relkind IN ('r', 'p')
          AND class.relname <> ALL($2::text[])`,
      [identity.schema_name, [...MIGRATION_OWNED_TABLES]],
    )

    await tx.exec(`REVOKE ALL PRIVILEGES ON SCHEMA ${quotedSchema} FROM ${quotedRuntimeRole}`)
    await tx.exec(`GRANT USAGE ON SCHEMA ${quotedSchema} TO ${quotedRuntimeRole}`)

    await tx.exec(`REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA ${quotedSchema} FROM ${quotedRuntimeRole}`)
    const qualifiedBusinessTables = businessTables.rows[0]?.qualified_names
    if (qualifiedBusinessTables !== undefined && qualifiedBusinessTables !== null) {
      // This list is also built by PostgreSQL `format('%I')`. Views are not part of the business-table contract.
      await tx.exec(
        `GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE ${qualifiedBusinessTables} TO ${quotedRuntimeRole}`,
      )
    }
    for (const table of ledgerTables) {
      const qualified = `${quotedSchema}.${await quotedIdentifier(tx, table)}`
      await tx.exec(`REVOKE ALL PRIVILEGES ON TABLE ${qualified} FROM ${quotedRuntimeRole}`)
      await tx.exec(`GRANT SELECT ON TABLE ${qualified} TO ${quotedRuntimeRole}`)
    }
    // Runtime read-only tables (the lexeme side table secret, migration 0128). If the runtime role could change it,
    // every existing key would stop matching and retrieval would silently return fewer results. A no-op where the table
    // does not exist yet.
    const readOnlyTables = await tx.query<{ readonly qualified_name: string }>(
      `SELECT format('%I.%I', namespace.nspname, class.relname) AS qualified_name
         FROM pg_class AS class
         JOIN pg_namespace AS namespace ON namespace.oid = class.relnamespace
        WHERE namespace.nspname = $1 AND class.relkind = 'r' AND class.relname = ANY($2::text[])`,
      [identity.schema_name, [...RUNTIME_READ_ONLY_TABLES]],
    )
    // Lexeme side table: the runtime role must be able to vacuum it (`recall/lexeme-removals.ts`: a Space with deleted
    // rows returns to the index only after a vacuum). MAINTAIN is a table-level privilege that exists from PostgreSQL
    // 17; older versions get no grant and those Spaces keep using the statement that does not read the side table.
    const maintainable = await tx.query<{ readonly qualified_name: string }>(
      `SELECT format('%I.%I', namespace.nspname, class.relname) AS qualified_name
         FROM pg_class AS class
         JOIN pg_namespace AS namespace ON namespace.oid = class.relnamespace
        WHERE namespace.nspname = $1 AND class.relkind = 'r' AND class.relname = ANY($2::text[])
          AND current_setting('server_version_num')::int >= 170000`,
      [identity.schema_name, [...RUNTIME_MAINTAIN_TABLES]],
    )
    for (const table of maintainable.rows) {
      await tx.exec(`GRANT MAINTAIN ON TABLE ${table.qualified_name} TO ${quotedRuntimeRole}`)
    }
    const noUpdateTables = await tx.query<{ readonly qualified_name: string }>(
      `SELECT format('%I.%I', namespace.nspname, class.relname) AS qualified_name
         FROM pg_class AS class
         JOIN pg_namespace AS namespace ON namespace.oid = class.relnamespace
        WHERE namespace.nspname = $1 AND class.relkind = 'r' AND class.relname = ANY($2::text[])`,
      [identity.schema_name, [...RUNTIME_NO_UPDATE_TABLES]],
    )
    for (const table of noUpdateTables.rows) {
      await tx.exec(`REVOKE UPDATE ON TABLE ${table.qualified_name} FROM ${quotedRuntimeRole}`)
    }
    for (const table of readOnlyTables.rows) {
      await tx.exec(`REVOKE ALL PRIVILEGES ON TABLE ${table.qualified_name} FROM ${quotedRuntimeRole}`)
      await tx.exec(`GRANT SELECT ON TABLE ${table.qualified_name} TO ${quotedRuntimeRole}`)
    }
    // Tables written only through the contracted definer routines: the runtime role reads them.
    const guarded = await existingTables(tx, identity.schema_name, DEFINER_GUARDED_TABLES)
    for (const table of guarded) {
      const qualified = `${quotedSchema}.${await quotedIdentifier(tx, table)}`
      await tx.exec(`REVOKE ALL PRIVILEGES ON TABLE ${qualified} FROM ${quotedRuntimeRole}`)
      await tx.exec(`GRANT SELECT ON TABLE ${qualified} TO ${quotedRuntimeRole}`)
    }
    for (const routine of contracted) {
      const signature = `${quotedSchema}.${await quotedIdentifier(tx, routine)}(${DEFINER_ROUTINE_TYPES[routine] ?? ""})`
      await tx.exec(`REVOKE ALL ON FUNCTION ${signature} FROM PUBLIC`)
      // Every other grantee loses it too: only the runtime role (and the owner, implicitly) may run a definer routine.
      const grantees = await tx.query<{ readonly grantee: string }>(
        `SELECT DISTINCT quote_ident(role.rolname) AS grantee
           FROM pg_proc AS procedure, aclexplode(procedure.proacl) AS acl
           JOIN pg_roles AS role ON role.oid = acl.grantee
          WHERE procedure.oid = $1::regprocedure AND acl.grantee <> procedure.proowner AND role.rolname <> $2`,
        [`${identity.schema_name}.${routine}(${DEFINER_ROUTINE_TYPES[routine] ?? ""})`, runtimeRole],
      )
      for (const row of grantees.rows) await tx.exec(`REVOKE ALL ON FUNCTION ${signature} FROM ${row.grantee}`)
      await tx.exec(`GRANT EXECUTE ON FUNCTION ${signature} TO ${quotedRuntimeRole}`)
    }

    await tx.exec(`REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA ${quotedSchema} FROM ${quotedRuntimeRole}`)
    await tx.exec(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA ${quotedSchema} TO ${quotedRuntimeRole}`)

    await tx.exec(
      `ALTER DEFAULT PRIVILEGES FOR ROLE ${quotedMigrationRole} IN SCHEMA ${quotedSchema}`
        + ` REVOKE ALL PRIVILEGES ON TABLES FROM ${quotedRuntimeRole}`,
    )
    await tx.exec(
      `ALTER DEFAULT PRIVILEGES FOR ROLE ${quotedMigrationRole} IN SCHEMA ${quotedSchema}`
        + ` GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${quotedRuntimeRole}`,
    )
    await tx.exec(
      `ALTER DEFAULT PRIVILEGES FOR ROLE ${quotedMigrationRole} IN SCHEMA ${quotedSchema}`
        + ` REVOKE ALL PRIVILEGES ON SEQUENCES FROM ${quotedRuntimeRole}`,
    )
    await tx.exec(
      `ALTER DEFAULT PRIVILEGES FOR ROLE ${quotedMigrationRole} IN SCHEMA ${quotedSchema}`
        + ` GRANT USAGE, SELECT ON SEQUENCES TO ${quotedRuntimeRole}`,
    )

    const effective = await tx.query<{
      readonly schema_usage: boolean
      readonly schema_create: boolean
      readonly business_tables_match: boolean
      readonly read_only_tables_match: boolean
      readonly no_update_tables_match: boolean
      readonly guarded_tables_match: boolean
      readonly definers_match: boolean
      readonly ledger_select: boolean
      readonly ledger_write: boolean
      readonly sequences_match: boolean
    }>(
      `SELECT
         has_schema_privilege($1, namespace.oid, 'USAGE') AS schema_usage,
         has_schema_privilege($1, namespace.oid, 'CREATE') AS schema_create,
         COALESCE((
           SELECT bool_and(
             has_table_privilege($1, class.oid, 'SELECT')
             AND has_table_privilege($1, class.oid, 'INSERT')
             AND has_table_privilege($1, class.oid, 'UPDATE')
             AND has_table_privilege($1, class.oid, 'DELETE')
             AND NOT has_table_privilege($1, class.oid, 'TRUNCATE')
             AND NOT has_table_privilege($1, class.oid, 'REFERENCES')
             AND NOT has_table_privilege($1, class.oid, 'TRIGGER')
           )
             FROM pg_class AS class
            WHERE class.relnamespace = namespace.oid
              AND class.relkind IN ('r', 'p')
              AND class.relname <> ALL($2::text[])
              AND class.relname <> ALL($4::text[])
              AND class.relname <> ALL($5::text[])
              AND class.relname <> ALL($6::text[])
         ), true) AS business_tables_match,
         COALESCE((
           SELECT bool_and(
             has_table_privilege($1, class.oid, 'SELECT')
             AND has_table_privilege($1, class.oid, 'INSERT')
             AND NOT has_table_privilege($1, class.oid, 'UPDATE')
             AND has_table_privilege($1, class.oid, 'DELETE')
             AND NOT has_table_privilege($1, class.oid, 'TRUNCATE')
             AND NOT has_table_privilege($1, class.oid, 'REFERENCES')
             AND NOT has_table_privilege($1, class.oid, 'TRIGGER')
           )
             FROM pg_class AS class
            WHERE class.relnamespace = namespace.oid
              AND class.relkind = 'r'
              AND class.relname = ANY($5::text[])
         ), true) AS no_update_tables_match,
         COALESCE((
           SELECT bool_and(
             has_table_privilege($1, class.oid, 'SELECT')
             AND NOT has_table_privilege($1, class.oid, 'INSERT')
             AND NOT has_table_privilege($1, class.oid, 'UPDATE')
             AND NOT has_table_privilege($1, class.oid, 'DELETE')
             AND NOT has_table_privilege($1, class.oid, 'TRUNCATE')
             AND NOT has_table_privilege($1, class.oid, 'REFERENCES')
             AND NOT has_table_privilege($1, class.oid, 'TRIGGER')
           )
             FROM pg_class AS class
            WHERE class.relnamespace = namespace.oid
              AND class.relkind = 'r'
              AND class.relname = ANY($4::text[])
         ), true) AS read_only_tables_match,
         COALESCE((
           SELECT bool_and(
             has_table_privilege($1, class.oid, 'SELECT')
             AND NOT has_table_privilege($1, class.oid, 'INSERT')
             AND NOT has_table_privilege($1, class.oid, 'UPDATE')
             AND NOT has_table_privilege($1, class.oid, 'DELETE')
             AND NOT has_table_privilege($1, class.oid, 'TRUNCATE')
             AND NOT has_table_privilege($1, class.oid, 'REFERENCES')
             AND NOT has_table_privilege($1, class.oid, 'TRIGGER')
           )
             FROM pg_class AS class
            WHERE class.relnamespace = namespace.oid
              AND class.relkind IN ('r', 'p')
              AND class.relname = ANY($6::text[])
         ), true) AS guarded_tables_match,
         COALESCE((
           SELECT bool_and(
             has_function_privilege($1, procedure.oid, 'EXECUTE')
             AND NOT has_function_privilege('public', procedure.oid, 'EXECUTE')
             AND NOT EXISTS (
               SELECT 1 FROM aclexplode(procedure.proacl) AS acl JOIN pg_roles AS role ON role.oid = acl.grantee
                WHERE acl.privilege_type = 'EXECUTE' AND acl.grantee <> procedure.proowner AND role.rolname <> $1
             )
           )
             FROM pg_proc AS procedure
            WHERE procedure.pronamespace = namespace.oid
              AND procedure.prosecdef
         ), true) AS definers_match,
         COALESCE((
           SELECT bool_and(has_table_privilege($1, class.oid, 'SELECT'))
             FROM pg_class AS class
            WHERE class.relnamespace = namespace.oid AND class.relkind IN ('r', 'p') AND class.relname = ANY($2::text[])
         ), false) AS ledger_select,
         COALESCE((
           SELECT bool_or(
             has_table_privilege($1, class.oid, 'INSERT')
             OR has_table_privilege($1, class.oid, 'UPDATE')
             OR has_table_privilege($1, class.oid, 'DELETE')
             OR has_table_privilege($1, class.oid, 'TRUNCATE')
             OR has_table_privilege($1, class.oid, 'REFERENCES')
             OR has_table_privilege($1, class.oid, 'TRIGGER')
           )
             FROM pg_class AS class
            WHERE class.relnamespace = namespace.oid AND class.relkind IN ('r', 'p') AND class.relname = ANY($2::text[])
         ), false) AS ledger_write,
         COALESCE((
           SELECT bool_and(
             has_sequence_privilege($1, class.oid, 'USAGE')
             AND has_sequence_privilege($1, class.oid, 'SELECT')
             AND NOT has_sequence_privilege($1, class.oid, 'UPDATE')
           )
             FROM pg_class AS class
            WHERE class.relnamespace = namespace.oid
              AND class.relkind = 'S'
         ), true) AS sequences_match
       FROM pg_namespace AS namespace
       WHERE namespace.nspname = $3`,
      [
        runtimeRole, [...MIGRATION_OWNED_TABLES], identity.schema_name,
        [...RUNTIME_READ_ONLY_TABLES], [...RUNTIME_NO_UPDATE_TABLES], [...DEFINER_GUARDED_TABLES],
      ],
    )
    const privileges = effective.rows[0]
    if (
      privileges === undefined
      || !privileges.schema_usage
      || privileges.schema_create
      || !privileges.business_tables_match
      || !privileges.read_only_tables_match
      || !privileges.no_update_tables_match
      || !privileges.guarded_tables_match
      || !privileges.definers_match
      || !privileges.ledger_select
      || privileges.ledger_write
      || !privileges.sequences_match
    ) {
      throw new RuntimeDatabasePrivilegeError("effective_privileges_outside_contract")
    }
  })
}

/**
 * Migrates the database to the head of the edition's tracks. Runs under the session migration lock.
 *
 * With N concurrent deployments exactly one runs the migrations; the others wait for the lock, find the ledger complete
 * and return 0 applied (`migration-lock.test.ts`). Whether the schema is empty, adoptable or already has a ledger is
 * decided by the runner under the same lock.
 */
export async function migrateToLatest(
  config: PgConnectionConfig,
  edition: SchemaEdition = schemaEdition(),
): Promise<MigrationRun> {
  const client = await connectPgClient(config)
  const db = createClientDb(client, () => client.end())
  try {
    return await withMigrationLock(db, () => runMigrations(db, edition))
  } finally {
    await db.close()
  }
}

/**
 * Production deployment entry point: reconciles the runtime role privileges after migrating and before releasing the
 * same session lock.
 *
 * See `MigrationMode` for `mode`. `rolling-plan` is read-only: it neither migrates nor reconciles privileges.
 */
export async function migrateToLatestForRuntime(
  config: PgConnectionConfig,
  runtimeConfig: PgConnectionConfig,
  edition: SchemaEdition = schemaEdition(),
  mode: MigrationMode = "standard",
): Promise<MigrationRun> {
  const runtimeIdentity = await connectedRuntimeIdentity(runtimeConfig)
  const client = await connectPgClient(config)
  const db = createClientDb(client, () => client.end())
  try {
    return await withMigrationLock(db, async () => {
      const run = await runMigrations(db, edition, mode)
      if (mode !== "rolling-plan") {
        await reconcileRuntimeDatabasePrivileges(db, runtimeIdentity.role, runtimeIdentity.database)
      }
      return run
    })
  } finally {
    await db.close()
  }
}
