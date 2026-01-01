import { createHmac } from "node:crypto"

import { EngineError } from "../engine-error.js"

export const ACCOUNT_MEMORY_KEY_SECRET_ENV = "MIRABASE_ACCOUNT_MEMORY_KEY_SECRET"

export type AccountMemoryFingerprint = (tenant: string, principal: string, kind: string, text: string) => string

/**
 * Normalizes text before fingerprinting. `entry-distillation.ts` uses the same function to decide whether a confirmed
 * memory is still the same sentence when distillation reruns.
 */
export function normalizeMemoryText(text: string): string {
  return text.normalize("NFKC").trim().replace(/\s+/gu, " ").toLocaleLowerCase("en-US")
}

/** Keep the server key in the adapter closure, never in Engine.env or a database row. */
export function createAccountMemoryFingerprint(
  env: Readonly<Record<string, string | undefined>>,
): AccountMemoryFingerprint {
  const secret = env[ACCOUNT_MEMORY_KEY_SECRET_ENV]?.trim()
  if (secret === undefined || secret.length === 0) {
    if (env["NODE_ENV"]?.trim() === "production") {
      throw new Error(`${ACCOUNT_MEMORY_KEY_SECRET_ENV} is required in production`)
    }
    return () => {
      throw new EngineError("service_unavailable", 503, "Account memory fingerprint key is not configured")
    }
  }
  return (tenant, principal, kind, text) => createHmac("sha256", secret)
    .update(JSON.stringify([
      "mirabase.account-memory.forgotten/1",
      tenant,
      principal,
      kind,
      normalizeMemoryText(text),
    ]), "utf8")
    .digest("hex")
}
