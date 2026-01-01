import type { GeneratedSource } from "./generated-sources.js"
import type { VersionEdit } from "./version-edit.js"
import { z } from "zod"
import type { Transaction } from "@mirabase/database"
import type { Engine } from "../engine.js"
import type { WriteActor } from "../authority/write-authority.js"
import { newId } from "../ids.js"
import { writePreparedVersion, type PreparedVersion } from "./entry-version.js"
import { versionAuthorship } from "./version-metadata.js"

export const ChangeProposalSchema = z.object({
  version_created: z.boolean().optional(),
  proposal_id: z.string(), entry_id: z.string(), base_version_id: z.string(),
  actor_kind: z.enum(["user", "pi", "agent", "import", "system"]), actor_ref: z.string().optional(),
  title: z.string(), description: z.string().optional(), proposed_version_id: z.string(),
  status: z.enum(["open", "accepted", "rejected", "superseded"]),
  accepted_version_id: z.string().optional(), created_at: z.string(), handled_at: z.string().optional(),
})
export type ChangeProposal = z.infer<typeof ChangeProposalSchema>
export type ProposalRow = Omit<ChangeProposal, "proposal_id" | "created_at" | "handled_at"> & {
  id: string; created_at: string | Date; handled_at: string | Date | null
}
export function proposalView(row: ProposalRow): ChangeProposal {
  return ChangeProposalSchema.parse({ ...row, proposal_id: row.id,
    actor_ref: row.actor_ref ?? undefined, description: row.description ?? undefined,
    accepted_version_id: row.accepted_version_id ?? undefined,
    created_at: new Date(row.created_at).toISOString(),
    handled_at: row.handled_at == null ? undefined : new Date(row.handled_at).toISOString(),
  })
}

/** Caller holds the existing write-authority locks. A held capture never advances Entry pointers. */
export async function createChangeProposal(tx: Transaction, engine: Engine, input: {
  readonly sources?: readonly GeneratedSource[]
  readonly entryId: string; readonly baseVersionId: string; readonly title: string
  readonly description?: string; readonly prepared: PreparedVersion; readonly actor?: WriteActor
  /** `/v2` only: the proposer's review decision (`cloud-api/document-review.ts`). `/v1` does not pass it. */
  readonly documentReview?: "confirmed" | "candidate"
  /** `/v2` only: how the proposed bytes were written (`version-edit.ts`), carried to the version accepting it. */
  readonly edit?: VersionEdit
}): Promise<ChangeProposal> {
  const author = versionAuthorship(input.actor)
  await writePreparedVersion(tx, engine, { entryId: input.entryId, version: input.prepared,
    authorship: author, indexState: "held",
    ...(input.sources === undefined ? {} : { sources: input.sources }),
    ...(input.actor === undefined ? {} : { sourceActor: input.actor }),
    provenance: {
      updated_from: input.baseVersionId, title: input.title, operation: "replace", proposal: true,
      ...(input.documentReview === undefined ? {} : { documentReview: input.documentReview }),
      ...(input.edit === undefined ? {} : { edit: input.edit }),
    },
  })
  const row = (await tx.query<ProposalRow>(`INSERT INTO change_proposals
    (id,tenant,entry_id,base_version_id,actor_kind,actor_ref,title,description,proposed_version_id)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
    [newId("proposal"), engine.tenant, input.entryId, input.baseVersionId, author.kind, author.ref ?? null,
      input.title, input.description ?? null, input.prepared.id])).rows[0]!
  return { ...proposalView(row), version_created: false }
}
