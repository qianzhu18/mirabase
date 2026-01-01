import type { Client } from "pg"

import { bindDbToScope } from "@mirabase/database"

import { resolveStorageLayout } from "../bootstrap/runtime-boundary.js"
import { resolveEngineRoles } from "../bootstrap/runtime-role.js"
import { advisoryLockKey } from "../db/advisory-lock.js"
import { resolveMigrationPgConfig, resolveRuntimePgConfig } from "../db/db-config.js"
import { connectPgClient, createClientDb } from "../db/db-pg.js"
import { EngineError } from "../engine-error.js"
import { migrateToLatestForRuntime } from "../migrations/deploy.js"
import { ensureDeveloperAuditIndexes } from "../ops/developer-audit-indexes.js"
import { bootstrapDeveloperTenant } from "../ops/developer-bootstrap.js"
import {
  applySecrets,
  loadOrCreateSecrets,
  readCredentials,
  type StarterCredentials,
  starterStateDir,
  writeCredentials,
} from "./starter-state.js"
import { withoutTrailingSlashes } from "../requests/developer-public-url.js"

/**
 * Starter mode: one engine container and one PostgreSQL, `docker compose -f compose.quickstart.yml up`. Before the
 * normal server starts, this
 *
 * 1. refuses a second replica: a session-level advisory lock on the database is held for the life of the process;
 * 2. creates, or reads back, the deployment secrets in the data volume (`starter-state.ts`);
 * 3. runs the migrations (the step a production deployment runs separately with `dist/migrate.js`);
 * 4. on the first start, opens the local tenant and writes its root key to `credentials.json` in the data volume, and
 *    prints it once.
 *
 * Every step is the code the production commands run; only their order is automated. It needs the owner and runtime
 * database URLs a production deployment has (`MIRABASE_MIGRATION_DATABASE_URL`, `MIRABASE_DATABASE_URL`). It is not a
 * production mode: one process, one machine, migrations at startup.
 */

export const STARTER_TENANT_ENV = "MIRABASE_STARTER_TENANT"
const DEFAULT_TENANT = "local"
const LOCK_PARTS = ["mirabase", "starter-single-replica"] as const

export type StarterPrepared = {
  readonly credentials: StarterCredentials | undefined
  /** True when this start opened the tenant: the key is printed only then. */
  readonly openedTenant: boolean
  /** Holds the single-replica lock; closed when the process exits. */
  readonly lockClient: Client
}

export function starterApiUrl(env: NodeJS.ProcessEnv): string {
  const configured = env["MIRABASE_PUBLIC_BASE_URL"]?.trim()
  if (configured !== undefined && configured !== "") return withoutTrailingSlashes(configured)
  return `http://127.0.0.1:${env["MIRABASE_PORT"]?.trim() || "4010"}`
}

async function holdSingleReplicaLock(env: NodeJS.ProcessEnv): Promise<Client> {
  const client = await connectPgClient({ ...resolveMigrationPgConfig(env), applicationName: "mirabase-starter-lock" })
  const result = await client.query<{ readonly held: boolean }>("SELECT pg_try_advisory_lock($1::bigint) AS held", [
    advisoryLockKey(LOCK_PARTS),
  ])
  if (result.rows[0]?.held !== true) {
    await client.end()
    throw new Error(
      "another starter engine is already running against this database; the starter runs one replica. "
        + "For more than one replica use the production Compose file or the Helm chart (docs/self-hosting.md)",
    )
  }
  return client
}

async function openLocalTenant(env: NodeJS.ProcessEnv, stateDir: string): Promise<StarterCredentials | undefined> {
  const tenantId = env[STARTER_TENANT_ENV]?.trim() || DEFAULT_TENANT
  const client = await connectPgClient({ ...resolveMigrationPgConfig(env), applicationName: "mirabase-starter-bootstrap" })
  const db = createClientDb(client, () => client.end())
  try {
    await ensureDeveloperAuditIndexes(db)
    const receipt = await bootstrapDeveloperTenant(bindDbToScope(db, { kind: "tenant", tenant: tenantId }), {
      tenantId, spaceName: "Default", keyName: "starter-root",
    })
    const credentials: StarterCredentials = {
      api_url: starterApiUrl(env),
      api_key: receipt.key.token,
      tenant_id: tenantId,
      space_id: receipt.space_id,
      key_id: receipt.key.id,
    }
    await writeCredentials(stateDir, credentials)
    return credentials
  } catch (error) {
    // The tenant exists but its key file does not: the volume was replaced while the database was kept. The key cannot
    // be reissued from the hash; say how to get one rather than open a second tenant.
    if (error instanceof EngineError && error.code === "tenant_not_empty") {
      console.warn(
        `[starter] tenant ${tenantId} already exists but ${stateDir}/credentials.json is missing. Issue a new key with `
          + "POST /v2/api-keys using an existing key, or start over with `docker compose -f compose.quickstart.yml down -v`.",
      )
      return undefined
    }
    throw error
  } finally {
    await db.close()
  }
}

export async function prepareStarter(env: NodeJS.ProcessEnv = process.env): Promise<StarterPrepared> {
  const roles = resolveEngineRoles(env)
  if (roles.size !== 3) {
    throw new Error("the starter runs every role in one process; unset MIRABASE_ROLE or set it to all")
  }
  const storage = resolveStorageLayout(env)
  const stateDir = starterStateDir(storage.root)
  const lockClient = await holdSingleReplicaLock(env)
  try {
    const { secrets, created } = await loadOrCreateSecrets(stateDir)
    applySecrets(env, secrets)
    if (created) console.log(`[starter] generated deployment secrets in ${stateDir}/secrets.json; back up the data volume with it`)

    const run = await migrateToLatestForRuntime(resolveMigrationPgConfig(env), resolveRuntimePgConfig(env))
    console.log(`[starter] database at migration ${run.latestVersion} (applied ${run.applied} now)`)

    const existing = await readCredentials(stateDir)
    if (existing !== undefined) return { credentials: existing, openedTenant: false, lockClient }
    const opened = await openLocalTenant(env, stateDir)
    return { credentials: opened, openedTenant: opened !== undefined, lockClient }
  } catch (error) {
    await lockClient.end().catch(() => undefined)
    throw error
  }
}

/** What turns text into vectors, in the words of docs/configuration.md. The live check is `dist/ops/models-check-cli.js`. */
function embeddingLine(env: NodeJS.ProcessEnv): string {
  const mode = env["MIRABASE_EMBEDDING"]?.trim() ?? ""
  const model = env["MIRABASE_EMBED_MODEL"]?.trim() ?? ""
  if (mode === "hash") return "offline (hash): search ranks by shared words, not by meaning"
  if (mode === "local" && (env["MIRABASE_EMBED_URL"]?.trim() ?? "").startsWith("http://embeddings:8080")) {
    return `${model || "the bundled model"}, running on this machine (the embeddings service)`
  }
  if (mode === "") return "not configured"
  return model === "" ? mode : `${model} (${mode})`
}

/** The lines printed before the server's own banner. The key appears only on the start that created it. */
export function starterBanner(prepared: StarterPrepared, env: NodeJS.ProcessEnv): string {
  const lines = ["", "Mirabase starter"]
  const url = starterApiUrl(env)
  lines.push(`  API:        ${url}`)
  if (prepared.credentials !== undefined) {
    lines.push(`  Tenant:     ${prepared.credentials.tenant_id} (Space "Default")`)
    if (prepared.openedTenant) {
      // Only a prefix: container logs are kept and shipped (`docker logs`, log drivers), and the starter also runs on
      // servers. The whole key is in the data volume; the `env` command prints it.
      lines.push(`  API key:    ${prepared.credentials.api_key.slice(0, 12)}… (created; print it with the env command below)`)
    }
  }
  const llm = env["LLM_BASE_URL"]?.trim()
  const model = env["LLM_MODEL"]?.trim()
  if (llm === undefined || llm === "") {
    lines.push("  Answers:    no model. Files, versions, branches and search work; answers and memories do not")
  } else if (model === "stub-answer") {
    lines.push("  Answers:    the stand-in model (examples/stub-model). Citations, versions and memory provenance")
    lines.push("              are real; the wording is not")
  } else {
    lines.push(`  Answers:    ${model ?? "(LLM_MODEL unset)"}`)
  }
  lines.push(`  Embeddings: ${embeddingLine(env)}`)
  lines.push("  Models:     ./scripts/setup-models.sh finds a provider key or a local Ollama, writes .env and checks each model")
  lines.push("  Not for real data: fixed database passwords and plain HTTP. Keep it on this machine (docs/self-hosting.md)")
  lines.push("  Next:       eval \"$(docker compose -f compose.quickstart.yml exec engine node dist/starter/main.js env)\"")
  lines.push("              docker compose -f compose.quickstart.yml exec engine node dist/starter/main.js demo")
  lines.push("")
  return lines.join("\n")
}
