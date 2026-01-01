import type { WriteActor } from "../authority/write-authority.js"
import { hashBytes } from "../processing/lineage-hash.js"

export type VersionAuthorship = { readonly kind: "user" | "pi" | "agent" | "import" | "system"; readonly ref: string | null }

/** Only verified server actors reach this seam. Public metadata has no authorship fields. */
export function versionAuthorship(actor?: WriteActor, userRef?: string): VersionAuthorship {
  const agent = actor?.delegation?.grantId ?? actor?.entryDelegation?.grantId ?? actor?.agentPrincipalId
  return agent === undefined ? { kind: "user", ref: userRef ?? null } : { kind: "agent", ref: agent }
}

export function normalizedContentHash(content: string): string {
  return hashBytes(content.normalize("NFC").replace(/\r\n?/g, "\n").trim())
}
