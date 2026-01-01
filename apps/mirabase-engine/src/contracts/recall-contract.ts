import { LOCATOR_TYPES, EvidenceLocatorSchema, type LocatorType } from "@mirabase/evidence"
export { LOCATOR_TYPES, EvidenceLocatorSchema, HeadingLocatorSchema } from "@mirabase/evidence"
export type { EvidenceLocator, HeadingLocator, LocatorType } from "@mirabase/evidence"
import { z } from "zod"

import { EntryScopeIdsSchema, EphemeralContextSchema } from "../contract.js"
import { cloudInputString } from "../requests/cloud-input-string.js"
import { isValidTimeZone } from "../recall/answer-dates.js"
import { OUTPUT_LANGUAGE_TAG, OUTPUT_LANGUAGE_TAG_MAX_CHARS } from "../recall/answer-output-language.js"
import { PublicRetrievalProfileSchema, RetrievalPolicySnapshotSchema } from "./retrieval-policy-contract.js"

const LabelSchema = cloudInputString(128, "trim", "nonempty")
export const MAX_QUERY_CHARS = 4_000
/**
 * Input limit for multi-turn history. Wider than what the server uses (12 turns) so a client that sends more is not
 * rejected; the server truncates the rest.
 */
const MAX_HISTORY_TURNS = 40
const MAX_HISTORY_TURN_CHARS = 8_000

export const RECALL_MAX_TOP_K = 50
export const RECALL_DEFAULT_TOP_K = 8
export const RECALL_DEFAULT_DEADLINE_MS = 5_000
export const RECALL_MAX_DEADLINE_MS = 30_000
/** Wire values of TypeSpec `AnswerScopeFallback`. */
export const ANSWER_SCOPE_FALLBACKS = ["none", "all_visible"] as const
/**
 * Wire values of TypeSpec `AnswerResponseFeature`: the optional final-frame field groups the caller declares it
 * understands.
 */
export const ANSWER_RESPONSE_FEATURES = ["search_scope", "pending_entries"] as const
export type AnswerResponseFeature = (typeof ANSWER_RESPONSE_FEATURES)[number]

/** Wire values of TypeSpec `RecallTier`. */
export const RECALL_TIERS = ["knowledge", "user-context"] as const

/**
 * `scope.tiers` (TypeSpec `RecallScope.tiers`; defaults to `["knowledge"]`).
 *
 * The knowledge tier is searched as usual. The user-context tier (`UserContextItem`) has no storage yet and contributes
 * nothing, so including it does not change results. A request for only the user-context tier is rejected: silently
 * returning knowledge-tier results is the confusion tiers exist to prevent.
 */
const RecallTiersSchema = z
  .array(z.enum(RECALL_TIERS))
  .min(1)
  .max(RECALL_TIERS.length)
  .refine((tiers) => new Set(tiers).size === tiers.length, { message: "scope.tiers members must be unique" })
  .refine((tiers) => tiers.includes("knowledge"), {
    message: "the user-context tier has no stored items yet; include knowledge",
  })

export const RecallScopeSchema = z
  .object({
    // A present `scope` must narrow. `{}` or `[]` must not be read as "all visible Spaces".
    space_ids: z.array(cloudInputString(256, "trim", "nonempty")).min(1).max(64),
    // Limit the raw array length first, then deduplicate. Ownership is checked by the server after visible Spaces are
    // resolved.
    entry_ids: EntryScopeIdsSchema.optional(),
    tiers: RecallTiersSchema.optional(),
  })
  .strict()

export const RecallFiltersSchema = z
  .object({
    source_types: z.array(LabelSchema).min(1).max(32).optional(),
    languages: z.array(LabelSchema).min(1).max(16).optional(),
  })
  .strict()

/** Default declared set: callers older than 0.2 only know the v1 heading shape. */
export const DEFAULT_LOCATOR_TYPES: readonly LocatorType[] = ["heading"]

const LocatorTypesSchema = z
  .array(z.enum(LOCATOR_TYPES))
  .min(1)
  .max(LOCATOR_TYPES.length)
  .refine((types) => new Set(types).size === types.length, { message: "locator_types members must be unique" })
  // heading is the chunk-level fallback every modality can produce. Without it the guarantee that each hit's
  // `locator.type` is in the declared set could not hold for all content.
  .refine((types) => types.includes("heading"), { message: "locator_types must contain heading" })

const SharedRetrievalRequestFields = {
  query: cloudInputString(MAX_QUERY_CHARS, "trim", "nonempty"),
  profile: PublicRetrievalProfileSchema.optional(),
  /** Commitments enter model context only for an explicit prepare/review request. */
  memory_context: z.enum(["prepare", "review"]).optional(),
  scope: RecallScopeSchema.optional(),
  filters: RecallFiltersSchema.optional(),
  top_k: z.number().int().min(1).max(RECALL_MAX_TOP_K).optional(),
  locator_types: LocatorTypesSchema.optional(),
} as const

/** Retrieves evidence only. This request never calls the answer model. */
export const RecallRequestSchema = z
  .object({
    ...SharedRetrievalRequestFields,
    deadline_ms: z.number().int().min(1).max(RECALL_MAX_DEADLINE_MS).optional(),
  })
  .strict()
export type RecallRequest = z.infer<typeof RecallRequestSchema>

/**
 * Generates an answer. The ephemeral page enters only the model's isolated data fence; it is not searched, cited or
 * persisted.
 *
 * `context_only: true` does no retrieval and answers from `ephemeral_context` alone: the final frame's `evidence` is
 * always empty and `partial` always false. `ephemeral_context` is required, otherwise 422. `scope` stays optional: when
 * given, ownership is still checked (an invisible Space is 404) but it is not used for retrieval. `history`, `profile`,
 * `filters`, `top_k` and `locator_types` have no effect in this mode.
 */
export const AnswerRequestSchema = z
  .object({
    ...SharedRetrievalRequestFields,
    ephemeral_context: EphemeralContextSchema.optional(),
    context_only: z.boolean().optional(),
    /**
     * Earlier turns of the conversation (optional), oldest first, `user` and `assistant` only. The server keeps the
     * latest 12 turns and 12,000 characters. The model receives them as real conversation turns; retrieval does not use
     * the text of earlier answers. When present, the `上一轮回答：` prefix is no longer split out of `query`.
     */
    history: z
      .array(
        z
          .object({
            role: z.enum(["user", "assistant"]),
            content: cloudInputString(MAX_HISTORY_TURN_CHARS, "trim", "nonempty"),
          })
          .strict(),
      )
      .max(MAX_HISTORY_TURNS)
      .optional(),
    /**
     * The asker's IANA time zone, such as `Asia/Shanghai` (optional). Decides what "today" and "last week" mean and how
     * evidence save times are written. Defaults to the deployment setting, then UTC.
     */
    timezone: cloudInputString(64, "trim", "nonempty")
      .refine(isValidTimeZone, { message: "timezone must be an IANA time zone name" })
      .optional(),
    /**
     * Whether to widen the scope when the given Spaces cannot answer (optional). Omitted is the same as `"none"`: no
     * widening, so a given `scope` really narrows and API key and Agent callers never get content from other Spaces.
     * `"all_visible"`: when there is no evidence, the model abstains or nothing is cited, the question is asked again
     * over every Space the principal can see. Intended for the first-party App only. With `entry_ids` the entry
     * selection is a hard bound and no widening happens.
     */
    scope_fallback: z.enum(ANSWER_SCOPE_FALLBACKS).optional(),
    /**
     * Which optional final-frame fields the caller wants. Unlisted fields are never sent: SDKs up to parse the
     * final frame against a closed key set and treat an extra key as a protocol error. `search_scope` enables
     * `searched_space_ids` and `scope_fallback`; `pending_entries` enables `pending_entries`. Members must be unique.
     */
    response_features: z
      .array(z.enum(ANSWER_RESPONSE_FEATURES))
      .min(1)
      .max(ANSWER_RESPONSE_FEATURES.length)
      .refine((features) => new Set(features).size === features.length, {
        message: "response_features members must be unique",
      })
      .optional(),
    /**
     * Language of the answer (optional): a BCP 47 style tag such as `en`, `en-US` or `zh-Hans-CN`. When the primary
     * language is in `ANSWER_OUTPUT_LANGUAGES`, the system prompt gains one line asking for that language; other tags
     * are accepted and ignored. Affects generation only: it does not enter the retrieval query or history folding, and
     * the sentence used to abstain and the `[cN]` citation protocol are unchanged. A server that supports it sends
     * `Mirabase-Answer-Features: output_language` on every response.
     */
    output_language: z
      .string()
      .max(OUTPUT_LANGUAGE_TAG_MAX_CHARS)
      .regex(OUTPUT_LANGUAGE_TAG, { message: "output_language must be a BCP 47 language tag such as en or zh-CN" })
      .optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.scope?.entry_ids !== undefined && value.ephemeral_context !== undefined) {
      context.addIssue({ code: "custom", path: ["ephemeral_context"], message: "An entry-scoped answer cannot use external context" })
    }
    if (value.context_only === true && value.ephemeral_context === undefined) {
      context.addIssue({
        code: "custom",
        path: ["context_only"],
        message: "context_only requires ephemeral_context",
      })
    }
    // Widening must be disclosed: without `search_scope` the caller could not tell which Space the answer came from.
    if (value.scope_fallback === "all_visible" && value.response_features?.includes("search_scope") !== true) {
      context.addIssue({
        code: "custom",
        path: ["scope_fallback"],
        message: "scope_fallback all_visible requires response_features to include search_scope",
      })
    }
  })
export type AnswerRequest = z.infer<typeof AnswerRequestSchema>

export const RecallEvidenceSchema = z
  .object({
    entry_id: z.string(),
    version_id: z.string(),
    chunk_id: z.string(),
    /**
     * Stable citation id scoped to the response (c1, c2, ... in result order). The answer text cites it inline as
     * `[cN]`.
     */
    citation_id: z.string().regex(/^c[1-9][0-9]*$/),
    title: z.string(),
    snippet: z.string(),
    locator: EvidenceLocatorSchema,
    /** Every real region the citation covers. `locator` is the first one and the initial jump target. */
    locators: z.array(EvidenceLocatorSchema).min(1).max(4096),
    source_type: z.string(),
    /**
     * The Space this evidence belongs to. `null` means the hit has no Space (ephemeral page context has no `entries`
     * row, and legacy personal entries may have none), not that it was not looked up. Lets callers show where evidence
     * came from without fetching each entry.
     */
    space_id: z.string().nullable(),
    score: z.number(),
    processing_status: z.literal("published"),
  })
  .strict()
export type RecallEvidence = z.infer<typeof RecallEvidenceSchema>

export const RecallResponseSchema = z
  .object({
    results: z.array(RecallEvidenceSchema),
    policy: RetrievalPolicySnapshotSchema,
    partial: z.boolean(),
    trace_id: z.string(),
  })
  .strict()
export type RecallResponse = z.infer<typeof RecallResponseSchema>

export const AnswerDeltaDataSchema = z.object({ text: z.string().min(1) }).strict()
export type AnswerDeltaData = z.infer<typeof AnswerDeltaDataSchema>

/**
 * Entries in this turn's evidence whose text is not available yet (optional): `link_only` means only the link was
 * saved, `processing` means a newer version is still being processed. Present only when the request's
 * `response_features` lists `pending_entries` and there is at least one such entry.
 */
export const AnswerPendingEntrySchema = z
  .object({
    entry_id: z.string(),
    citation_ids: z.array(z.string().regex(/^c[1-9][0-9]*$/)).min(1),
    state: z.enum(["link_only", "processing"]),
  })
  .strict()

const AnswerFinalBase = {
  evidence: z.array(RecallEvidenceSchema),
  partial: z.boolean(),
  trace_id: z.string(),
  pending_entries: z.array(AnswerPendingEntrySchema).min(1).optional(),
  /**
   * The Spaces searched for this frame's evidence (optional). Always present on library answers when
   * `response_features` lists `search_scope`; absent for `context_only`, which does not search.
   */
  searched_space_ids: z.array(z.string()).optional(),
  /**
   * True when the scoped Spaces could not answer (no evidence, the model abstained or nothing was cited) and the
   * question was asked again over all visible Spaces because of `scope_fallback: "all_visible"` (optional). When true,
   * `searched_space_ids` lists all visible Spaces. Belongs to the `search_scope` feature.
   */
  scope_fallback: z.boolean().optional(),
  ephemeral_context_truncated: z
    .object({
      original_chars: z.number().int().min(1),
      used_chars: z.number().int().min(1),
    })
    .strict()
    .optional(),
} as const

export const AnsweredFinalDataSchema = z
  .object({
    status: z.literal("answered"),
    answer: z.string().min(1),
    ...AnswerFinalBase,
  })
  .strict()

export const AbstainedFinalDataSchema = z
  .object({
    status: z.literal("abstained"),
    // The field is required but may be empty. Machine decisions use `reason` only, never the display text.
    answer: z.string(),
    reason: z.enum(["no_evidence", "insufficient_evidence", "model_abstained"]),
    ...AnswerFinalBase,
  })
  .strict()

export const AnswerFinalDataSchema = z.discriminatedUnion("status", [
  AnsweredFinalDataSchema,
  AbstainedFinalDataSchema,
])
export type AnswerFinalData = z.infer<typeof AnswerFinalDataSchema>

export const AnswerErrorDataSchema = z
  .object({
    error: z
      .object({
        code: z.string().min(1),
        status: z.number().int().min(400).max(599),
        message: z.string().min(1),
        request_id: z.string().min(1),
        trace_id: z.string().min(1).optional(),
      })
      .strict(),
  })
  .strict()
export type AnswerErrorData = z.infer<typeof AnswerErrorDataSchema>
