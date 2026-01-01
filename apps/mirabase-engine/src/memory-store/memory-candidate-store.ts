import { EngineError } from "../engine-error.js"
import {
  MemoryCandidateSchema, MemoryCandidateSummarySchema,
  type CreateMemoryCandidateRequest, type MemoryCandidate, type MemoryCandidateSummary,
} from "../contracts/memory-candidate-contract.js"

export const CANDIDATE_SOURCE_TYPE = "memory_candidate"

export type CandidateRow = {
  readonly id: string
  readonly tenant: string
  readonly principal_id: string
  readonly title: string
  readonly content: string
  readonly source_reference: string | null
  readonly supporting_entry_ids: unknown
  readonly status: string
  readonly confirmed_entry_id: string | null
  readonly confirmed_version_id: string | null
  readonly confirmed_job_id: string | null
  readonly created_at: string | Date
}

export const CANDIDATE_COLUMNS = `
  id, tenant, principal_id, title, content, source_reference, supporting_entry_ids, status,
  confirmed_entry_id, confirmed_version_id, confirmed_job_id, created_at
`

export function candidateView(row: CandidateRow): MemoryCandidate {
  return MemoryCandidateSchema.parse({
    candidate_id: row.id,
    title: row.title,
    content: row.content,
    status: row.status,
    created_at: new Date(row.created_at).toISOString(),
  })
}

export function candidateSummaryView(row: CandidateRow): MemoryCandidateSummary {
  return MemoryCandidateSummarySchema.parse({
    candidate_id: row.id,
    title: row.title,
    status: row.status,
    created_at: new Date(row.created_at).toISOString(),
  })
}

export function candidateNotFound(): EngineError {
  return new EngineError("not_found", 404, "Memory candidate not found", "candidate_id")
}

/**
 * Returns whether the stored candidate content and inputs equal the proposed input exactly. Otherwise one idempotency
 * key would refer to two different things.
 */
export function sameCandidateInput(row: CandidateRow, input: CreateMemoryCandidateRequest): boolean {
  const stored = JSON.stringify(row.supporting_entry_ids ?? [])
  const requested = JSON.stringify(input.supporting_entry_ids ?? [])
  return row.title === input.title
    && row.content === input.content
    && (row.source_reference ?? undefined) === input.source_reference
    && stored === requested
}

