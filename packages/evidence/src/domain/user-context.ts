export type UserContextScope = "global" | `space:${string}`
export type UserContextStatus = "active" | "superseded" | "retracted"

/**
 * A record already confirmed at the write boundary; this type does not verify the source, authorization or user
 * confirmation.
 */
export type UserContextItem = {
  readonly id: string
  readonly statement: string
  readonly scope: UserContextScope
  readonly source_kind: "manual" | "annotation" | "confirmed_suggestion"
  readonly source_annotation_ids: readonly string[]
  readonly valid_at: string | null
  readonly invalid_at: string | null
  readonly created_at: string
  readonly expired_at: string | null
  readonly status: UserContextStatus
  readonly superseded_by: string | null
  readonly confidence?: 1 | undefined
}
