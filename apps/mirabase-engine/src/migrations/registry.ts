/**
 * The edition of this process: its migration tracks and `SchemaBuild`. Everything in the engine that needs "the
 * migrations" or the build's schema facts reads them here, at the time of use, and does not know which build it is.
 *
 * The open-source edition is the default. A downstream build calls `installSchemaEdition` in its entry points (server,
 * migration command, operator tools, test setup) before anything reads the edition. Reading locks the choice: an
 * install after the first read fails, because some value has already been computed from the default. A process that
 * forgot to install its edition does not run silently as the open build either: its database has a ledger track the
 * open edition does not know, and opening it fails (`MIGRATION_LEDGER_MISMATCH`).
 */
import type { SchemaBuild, SchemaEdition } from "./edition.js"
import { OPEN_EDITION } from "./open-registry.js"
import { MigrationRegistryError } from "./types.js"

let installed: SchemaEdition | undefined
let read = false

export function installSchemaEdition(edition: SchemaEdition): void {
  if (installed === edition) return
  if (installed !== undefined) throw new MigrationRegistryError("another schema edition is already installed")
  if (read) throw new MigrationRegistryError("the schema edition was read before it was installed")
  installed = edition
}

export function schemaEdition(): SchemaEdition {
  read = true
  return installed ?? OPEN_EDITION
}

export function schemaBuild(): SchemaBuild {
  return schemaEdition().build
}

/** Number of migrations of the core track: what `/ready` reports as the required version. */
export function coreMigrationHead(): number {
  return schemaEdition().tracks[0]?.migrations.length ?? 0
}
