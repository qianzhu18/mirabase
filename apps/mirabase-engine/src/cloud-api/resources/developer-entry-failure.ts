import type { Queryable } from "@mirabase/database"

import type { AuthContext } from "../../access/auth/index.js"
import { developerProcessing } from "./developer-entry.js"
import { readEntryProcessing } from "../../entries/entry-store.js"

/**
 * Adds the failure reason (`knowledge.error`) to failed entries on read; the same value as `error` in `GET
 * /v2/entries/{id}/processing`: same reader, same visibility, same public wording (`developer-failure.ts`).
 *
 * Only failed entries are queried. Write receipts do not carry it (receipts are stored in the idempotency ledger).
 */
type WithKnowledge = { readonly id: string; readonly knowledge: { readonly state: string } }

export async function withFailureReasons<T extends WithKnowledge>(queryable: Queryable, auth: AuthContext, entries: readonly T[]): Promise<readonly T[]> {
  const failed = entries.filter((entry) => entry.knowledge.state === "failed")
  if (failed.length === 0) return entries
  const reasons = new Map(await Promise.all(failed.map(async (entry) => {
    const processing = await readEntryProcessing(queryable, auth, entry.id)
    const error = processing === undefined ? undefined : developerProcessing(processing)?.error
    return [entry.id, error] as const
  })))
  return entries.map((entry) => {
    const error = reasons.get(entry.id)
    return error === undefined ? entry : { ...entry, knowledge: { ...entry.knowledge, error } }
  })
}
