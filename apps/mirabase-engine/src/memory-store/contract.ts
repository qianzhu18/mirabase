import { z } from "zod"
import { cloudInputString } from "../requests/cloud-input-string.js"

export const ACCOUNT_MEMORY_KINDS = [
  "role",
  "project",
  "commitment",
  "preference",
  "person",
  "fact",
  "episode_summary",
  "interview_answer",
  "first_screen_pin",
  "ask_less",
] as const
/**
 * The account memory kinds the developer API accepts (`POST /v2/memories` with `scope: "account"`). The last three of
 * `ACCOUNT_MEMORY_KINDS` are the App's (onboarding answers, the home-screen pin, "ask less"): `/v2` never returns
 * `first_screen_pin` or `ask_less` from context or answer (`recall/account-memory-scope.ts`), so accepting them wrote
 * memories that silently did nothing.
 */
export const DEVELOPER_ACCOUNT_MEMORY_KINDS = [
  "role",
  "project",
  "commitment",
  "preference",
  "person",
  "fact",
  "episode_summary",
] as const satisfies readonly (typeof ACCOUNT_MEMORY_KINDS)[number][]
export const AccountMemoryKindSchema = z.enum(ACCOUNT_MEMORY_KINDS)
export type AccountMemoryKind = z.infer<typeof AccountMemoryKindSchema>
export const AccountMemoryStatusSchema = z.enum(["active", "candidate", "rejected", "forgotten"])

const Id = cloudInputString(256, "trim", "nonempty")
const Quote = cloudInputString(4_096, "trim", "nonempty")
const EntryIds = z.array(Id).min(1).max(128)
const Timestamp = z.iso.datetime({ offset: true })
export const AccountMemoryUsageEvidenceSchema = z.object({
  event_names: z.array(z.string().min(1).max(128).regex(/^[a-z][a-z0-9_-]*$/u)).min(1).max(32),
  window_days: z.number().int().min(1).max(365),
  count: z.number().int().min(1).max(2_147_483_647),
}).strict()
export const AccountMemorySourceSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("turn"), turn_id: Id, quote: Quote }).strict(),
  z.object({ kind: z.literal("entry"), entry_id: Id, quote: Quote }).strict(),
  z
    .object({ kind: z.literal("interview"), interview_step: Id, question_turn_id: Id, turn_id: Id, quote: Quote })
    .strict(),
  z.object({ kind: z.literal("inference"), entry_ids: EntryIds, quote: Quote }).strict(),
  z.object({ kind: z.literal("external_agent"), grant_id: Id, entry_ids: z.array(Id).max(128), quote: Quote }).strict(),
  z.object({ kind: z.literal("usage"), quote: Quote, evidence: AccountMemoryUsageEvidenceSchema }).strict(),
])
export type AccountMemorySource = z.infer<typeof AccountMemorySourceSchema>

const Value = z
  .record(z.string(), z.unknown())
  .refine(
    (value) => Buffer.byteLength(JSON.stringify(value), "utf8") <= 16_384,
    "value must be at most 16384 UTF-8 bytes",
  )

export const CreateAccountMemoryRequestSchema = z
  .object({
    kind: AccountMemoryKindSchema,
    text: cloudInputString(2_000, "trim", "nonempty"),
    value: Value.optional(),
    source: z.union([AccountMemorySourceSchema, z.literal("usage")]),
    evidence: AccountMemoryUsageEvidenceSchema.optional(),
    mode: z.enum(["explicit", "inferred", "selected", "interview"]),
    valid_from: Timestamp.optional(),
    valid_to: Timestamp.nullable().optional(),
    confidence: z.number().min(0).max(1).optional(),
    supersedes: Id.optional(),
    sensitive: z.boolean().optional(),
    idempotency_key: cloudInputString(512, "trim", "nonempty"),
  })
  .strict()
  .superRefine((input, context) => {
    if (input.source === "usage" ? input.evidence === undefined : input.evidence !== undefined) {
      context.addIssue({ code: "custom", path: ["evidence"], message: "evidence is required only with source: usage" })
    }
  })
  .refine(
    (input) =>
      input.valid_to == null ||
      input.valid_from === undefined ||
      Date.parse(input.valid_to) > Date.parse(input.valid_from),
    {
      message: "valid_to must be after valid_from",
      path: ["valid_to"],
    },
  )
  .transform(({ evidence, source, ...input }) => ({
    ...input,
    source: source === "usage"
      ? { kind: "usage" as const, quote: input.text, evidence: AccountMemoryUsageEvidenceSchema.parse(evidence) }
      : source,
  }))
export type CreateAccountMemoryRequest = z.infer<typeof CreateAccountMemoryRequestSchema>

export const AccountMemorySchema = z
  .object({
    memory_id: Id,
    claim_id: Id.nullable(),
    entry_id: Id.nullable(),
    candidate_id: Id.nullable(),
    kind: AccountMemoryKindSchema,
    text: z.string(),
    value: Value,
    status: z.enum(["active", "candidate", "rejected"]),
    source: AccountMemorySourceSchema,
    valid_from: Timestamp,
    valid_to: Timestamp.nullable(),
    recorded_at: Timestamp,
    confidence: z.number().min(0).max(1),
    superseded_by: Id.nullable(),
    undo_expires_at: Timestamp.nullable(),
    sensitive: z.boolean(),
  })
  .strict()
export type AccountMemory = z.infer<typeof AccountMemorySchema>

export const ListAccountMemoryRequestSchema = z
  .object({
    kind: AccountMemoryKindSchema.optional(),
    status: AccountMemoryStatusSchema.optional(),
    limit: z.coerce.number().int().min(1).max(200).optional(),
    cursor: z.string().min(1).max(1_024).optional(),
  })
  .strict()
export type ListAccountMemoryRequest = z.infer<typeof ListAccountMemoryRequestSchema>
export type AccountMemoryList = {
  readonly groups: readonly { readonly kind: AccountMemoryKind; readonly items: readonly AccountMemory[] }[]
  readonly next_cursor: string | null
}
export type AccountMemoryForgetReceipt = { readonly memory_id: string; readonly status: "forgotten" }
