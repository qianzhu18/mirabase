import { randomBytes } from "node:crypto"

export type IdPrefix =
  | "proposal"
  // First-party product events (migration 0118).
  | "pev"
  // Developer API credentials (migration 0087).
  | "key"
  // MCP OAuth grants (migration 0136).
  | "ogr"
  // Developer API request log (migration 0124).
  | "rql"
  // Branches and checkpoints (migration 0096).
  | "brn"
  | "bcp"
  | "blb"
  // Path tree nodes, tombstones and delete batches (migration 0090).
  | "pnd"
  | "ptb"
  | "dlb"
  // Subtree jobs (migration 0099).
  | "tjb"
  // Space snapshots (migration 0101).
  | "snp"
  // Webhook subscriptions, delivery batches and delivery attempts (migration 0102).
  | "whk"
  | "whd"
  | "wha"
  // Dreaming runs (migration 0104).
  | "drm"
  // Dreaming proposals (migration 0105).
  | "mpr"
  // Knowledge layer runs and topics (migration 0144).
  | "kr"
  | "kt"
  // Team invitations (migration 0116).
  | "inv"
  // Prepaid token ledger rows and checkout records (migration developer-billing).
  | "bll"
  | "bco"
  // Billing alerts (migration usage-control).
  | "bal"
  | "ent"
  | "ver"
  | "cap"
  | "doc"
  | "chk"
  | "col"
  | "src"
  | "fil"
  | "job"
  | "trc"
  | "req"
  | "fpt"
  | "fpv"
  | "rev"
  | "fld"
  | "tag"
  | "lst"
  | "row"
  | "epi"
  | "upl"
  // Cloud memory candidates (migration 0025).
  | "mcd"
  // Principals in the cloud identity directory (migration 0029).
  | "prn"
  // Consolidation run ledger rows (migration 0034).
  | "crn"
  // Drift snapshot rows of projection reconciliation (migration 0036).
  | "drf"
  // Sign-off rows for the vector storage format cutover (migration 0038).
  | "ctv"
  // Space publications and forks (migration 0044).
  | "pub"
  | "snp"
  | "frk"
  // Public durable receipt for an atomic Space relocate-or-purge command (migration 0047).
  | "slr"
  // Read access audit rows (migration 0061).
  | "acc"
  // External model call ledger rows (migration 0071).
  | "pce"
  | "mbr"
  // Rows of the opt-in answer question log (migration 0072).
  | "aql"
  // Console tenants, accounts, identities, sessions and email verification codes (migration 0095).
  | "ten"
  | "dac"
  | "did"
  | "ses"
  | "elc"
  // Tombstones of deleted accounts (migration 0131).
  | "dca"

export function newId(prefix: IdPrefix): string {
  return `${prefix}_${randomBytes(8).toString("hex")}`
}
