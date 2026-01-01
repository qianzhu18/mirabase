import { expect, test } from "vitest"

import { RuntimeDatabasePrivilegeError } from "../migrations/deploy.js"
import { MigrationExecutionError } from "../migrations/types.js"
import { migrateHintOf, PRIVILEGE_HINTS, SCHEMA_PERMISSION_HINT } from "./migrate-command.js"

// A database prepared by hand fails migrations in a few known ways; each gets one fixed hint line, chosen by stable
// codes only, because the error text that names roles and schemas is redacted.

test("a privilege reconciliation error gets the hint for its reason", () => {
  expect(migrateHintOf(new RuntimeDatabasePrivilegeError("foreign_schema_owner", "schema=public"))).toBe(PRIVILEGE_HINTS.foreign_schema_owner)
  expect(migrateHintOf(new RuntimeDatabasePrivilegeError("foreign_object_owner"))).toBe(PRIVILEGE_HINTS.foreign_object_owner)
  expect(migrateHintOf(new RuntimeDatabasePrivilegeError("schema_missing"))).toBeUndefined()
})

test("permission denied for schema (42501) inside a migration gets the ALTER SCHEMA hint", () => {
  const pgError = Object.assign(new Error("permission denied for schema public"), { code: "42501" })
  expect(migrateHintOf(new MigrationExecutionError(1, "baseline", pgError))).toBe(SCHEMA_PERMISSION_HINT)
  expect(migrateHintOf(pgError)).toBe(SCHEMA_PERMISSION_HINT)
  // Another 42501 (a table, a function) or another code: no guess.
  expect(migrateHintOf(Object.assign(new Error("permission denied for table entries"), { code: "42501" }))).toBeUndefined()
  expect(migrateHintOf(Object.assign(new Error("permission denied for schema public"), { code: "23505" }))).toBeUndefined()
  expect(migrateHintOf(new Error("connection reset"))).toBeUndefined()
})
