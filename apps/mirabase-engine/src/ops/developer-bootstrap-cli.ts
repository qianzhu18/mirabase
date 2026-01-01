/**
 * Developer API bootstrap command: the first admin, default Space and root key of a new tenant. An operator entry
 * point, run once.
 *
 *   MIRABASE_DEVELOPER_API=on MIRABASE_DEVELOPER_BOOTSTRAP_DATABASE_URL=postgres://… \
 *     pnpm -C apps/mirabase-engine developer-bootstrap --tenant <tenant>
 *
 * Optional: `--space-name`, `--key-name`. The root key appears in plaintext once, in the single JSON line on stdout;
 * the database holds only its hash, so keep stdout out of pipeline logs. An existing tenant uses `/v2/api-keys`.
 *
 * `--recover` issues a new key for an existing tenant's first admin instead of opening the tenant: the way back for an
 * operator who lost the root key (`recoverDeveloperRootKey`). It revokes nothing; revoke the lost key with the new one.
 *
 * The connection string is specific to this command and never falls back to the runtime or migration URL, and the
 * command refuses to run unless the switch is `on`. Both prevent it from writing to a database that is not the developer API's just because
 * the environment variables happen to be present.
 *
 * Audit indexes are created before the tenant is opened (`developer-audit-indexes.ts`), so the role must own
 * `access_events`. If that step fails the tenant is not yet open; fix and rerun.
 */

import { assertSafeTenant, bindDbToScope } from "@mirabase/database"

import { resolveMigrationPgConfig } from "../db/db-config.js"
import { connectPgClient, createClientDb } from "../db/db-pg.js"
import { DEVELOPER_API_ENV, developerApiEnabled } from "../developer-api/config.js"
import { safeErrorText } from "../observability/redaction.js"
import { ensureDeveloperAuditIndexes } from "./developer-audit-indexes.js"
import { bootstrapDeveloperTenant, recoverDeveloperRootKey, type DeveloperBootstrapInput } from "./developer-bootstrap.js"

const DATABASE_URL_ENV = "MIRABASE_DEVELOPER_BOOTSTRAP_DATABASE_URL"

type ParsedArgs = DeveloperBootstrapInput & { readonly recover: boolean }

function parseArgs(argv: readonly string[]): ParsedArgs {
  // pnpm 10 passes the `--` of `developer-bootstrap -- --tenant x` through: skip only that leading one.
  const raw = argv[0] === "--" ? argv.slice(1) : argv
  const recover = raw.includes("--recover")
  const args = raw.filter((arg) => arg !== "--recover")
  const values = new Map<string, string>()
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index]
    const value = args[index + 1]
    if (flag !== "--tenant" && flag !== "--space-name" && flag !== "--key-name") {
      throw new Error(`developer-bootstrap got an unknown argument ${JSON.stringify(flag)}`)
    }
    if (value === undefined || value.trim() === "") throw new Error(`${flag} needs a value`)
    values.set(flag, value.trim())
  }
  const tenantId = values.get("--tenant")
  if (tenantId === undefined) throw new Error("developer-bootstrap needs --tenant")
  if (recover && values.has("--space-name")) throw new Error("--space-name opens a tenant; --recover does not")
  return {
    tenantId: assertSafeTenant(tenantId),
    spaceName: values.get("--space-name") ?? "Default",
    keyName: values.get("--key-name") ?? (recover ? "root-recovered" : "root"),
    recover,
  }
}

async function main(): Promise<void> {
  const input = parseArgs(process.argv.slice(2))
  if (!developerApiEnabled(process.env)) throw new Error(`${DEVELOPER_API_ENV} must be on`)
  const url = process.env[DATABASE_URL_ENV]
  if (!url) throw new Error(`${DATABASE_URL_ENV} is required`)
  const config = resolveMigrationPgConfig({ MIRABASE_MIGRATION_DATABASE_URL: url })
  const client = await connectPgClient({ ...config, applicationName: "mirabase-developer-bootstrap" })
  const db = createClientDb(client, () => client.end())
  try {
    await ensureDeveloperAuditIndexes(db)
    const scoped = bindDbToScope(db, { kind: "tenant", tenant: input.tenantId })
    const receipt = input.recover
      ? await recoverDeveloperRootKey(scoped, input)
      : await bootstrapDeveloperTenant(scoped, input)
    console.log(JSON.stringify(receipt))
  } finally {
    await db.close()
  }
}

main().catch((error: unknown) => {
  console.error("developer-bootstrap failed:", safeErrorText(error))
  process.exitCode = 1
})
