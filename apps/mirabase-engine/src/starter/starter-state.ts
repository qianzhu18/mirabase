import { randomBytes } from "node:crypto"
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { join } from "node:path"

/**
 * Files the starter deployment keeps in its data volume, under `<MIRABASE_STORAGE_ROOT>/starter/` (mode 0700):
 *
 * - `secrets.json`: the secrets a deployment must keep for the life of its data, generated on the first start. The
 *   object-store key secret derives object names, so a new one would orphan every stored original.
 * - `credentials.json`: the API address and the root key of the local tenant, written once when the tenant is opened.
 *   The database holds only the key's hash; this file is the only copy of the plaintext.
 *
 * Both files are 0600 and written atomically (temporary file, then rename).
 */

export type StarterSecrets = {
  readonly operatorKey: string
  readonly objectKeySecret: string
  readonly memoryKeySecret: string
}

export type StarterCredentials = {
  readonly api_url: string
  readonly api_key: string
  readonly tenant_id: string
  readonly space_id: string
  readonly key_id: string
}

/** Environment variables that the starter fills from `secrets.json` when the deployment does not set them. */
const SECRET_ENV: Readonly<Record<keyof StarterSecrets, string>> = {
  operatorKey: "MIRABASE_API_KEY",
  objectKeySecret: "MIRABASE_OBJECT_STORE_KEY_SECRET",
  memoryKeySecret: "MIRABASE_ACCOUNT_MEMORY_KEY_SECRET",
}

export function starterStateDir(storageRoot: string): string {
  return join(storageRoot, "starter")
}

async function writePrivateJson(path: string, value: unknown): Promise<void> {
  const temporary = `${path}.${process.pid}.tmp`
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
  await rename(temporary, path)
}

async function readJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as unknown
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
    throw error
  }
}

function isRecordOfStrings(value: unknown, keys: readonly string[]): value is Record<string, string> {
  if (typeof value !== "object" || value === null) return false
  return keys.every((key) => typeof (value as Record<string, unknown>)[key] === "string" && (value as Record<string, string>)[key] !== "")
}

/** Reads `secrets.json`, or creates it on the first start. A file that exists but does not parse stops the start. */
export async function loadOrCreateSecrets(dir: string): Promise<{ readonly secrets: StarterSecrets; readonly created: boolean }> {
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const path = join(dir, "secrets.json")
  const existing = await readJson(path)
  if (existing !== undefined) {
    if (!isRecordOfStrings(existing, Object.keys(SECRET_ENV))) {
      throw new Error(`${path} exists but is not a starter secrets file; restore it from a backup or remove the data volume`)
    }
    return { secrets: existing as StarterSecrets, created: false }
  }
  const secrets: StarterSecrets = {
    operatorKey: randomBytes(24).toString("hex"),
    objectKeySecret: randomBytes(32).toString("hex"),
    memoryKeySecret: randomBytes(32).toString("hex"),
  }
  await writePrivateJson(path, secrets)
  return { secrets, created: true }
}

/**
 * Sets each secret variable the environment leaves unset. A variable the deployment sets wins, so an operator can
 * move to managed secrets without changing the starter.
 */
export function applySecrets(env: NodeJS.ProcessEnv, secrets: StarterSecrets): void {
  for (const [field, name] of Object.entries(SECRET_ENV) as [keyof StarterSecrets, string][]) {
    const current = env[name]?.trim()
    if (current === undefined || current === "") env[name] = secrets[field]
  }
}

export async function readCredentials(dir: string): Promise<StarterCredentials | undefined> {
  const value = await readJson(join(dir, "credentials.json"))
  if (value === undefined) return undefined
  if (!isRecordOfStrings(value, ["api_url", "api_key", "tenant_id", "space_id", "key_id"])) {
    throw new Error(`${join(dir, "credentials.json")} is not a starter credentials file`)
  }
  return value as StarterCredentials
}

export async function writeCredentials(dir: string, credentials: StarterCredentials): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await writePrivateJson(join(dir, "credentials.json"), credentials)
}
