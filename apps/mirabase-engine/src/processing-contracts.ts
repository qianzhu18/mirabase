import { z } from "zod"

export {
  ProcessingArtifactIdSchema,
  ProcessingIdSchema,
  ProcessingJobIdSchema,
  ProcessingRunIdSchema,
  parseProcessingArtifactId,
  parseProcessingId,
  parseProcessingJobId,
  parseProcessingRunId,
} from "./processing-contracts/ids.js"
export type { ProcessingArtifactId, ProcessingId, ProcessingJobId, ProcessingRunId } from "./processing-contracts/ids.js"
export {
  ProcessorMetadataSchema,
  isSafeProcessorMetadataValue,
  parseProcessorMetadata,
} from "./processing-contracts/metadata.js"
export type { ProcessorMetadataValue } from "./processing-contracts/metadata.js"
export {
  ProcessingCitationAnchorSchema,
  parseProcessingCitationAnchor,
} from "./processing-contracts/anchors.js"
export type { ProcessingCitationAnchor } from "./processing-contracts/anchors.js"
export {
  ProviderRateLimitError,
  RATE_LIMIT_BACKOFF_SECONDS,
  resolveRateLimitBackoffSeconds,
} from "./processing-contracts/rate-limit.js"
export { PermanentProcessingError } from "./processing-contracts/permanent.js"
export { DeferredRetryError } from "./processing-contracts/deferred-retry.js"
export { ContendedRetryError } from "./processing-contracts/contended-retry.js"
export { isModelQuotaExceeded, MODEL_QUOTAS, ModelQuotaExceededError, type ModelQuota } from "./processing-contracts/quota-exceeded.js"
export { isTransientProviderFailure, ProviderUnavailableError } from "./processing-contracts/provider-unavailable.js"
export {
  DEPENDENCY_OUTAGE_RETRY_DELAYS_SECONDS,
  dependencyOutageRetryDelaySeconds,
  isTransientDependencyFailure,
} from "./processing-contracts/dependency-unavailable.js"

import { ProcessingArtifactIdSchema, ProcessingIdSchema } from "./processing-contracts/ids.js"
import { ProcessorMetadataSchema } from "./processing-contracts/metadata.js"
import { PermanentProcessingError } from "./processing-contracts/permanent.js"
import { ModelQuotaExceededError } from "./processing-contracts/quota-exceeded.js"
import { ProviderRateLimitError } from "./processing-contracts/rate-limit.js"

export const CANONICAL_CAPABILITY_SLOTS = [
  "structured_text_vision",
  "embedding",
  "rerank",
  "web_extract",
  "ocr",
  "asr",
  "language_detect",
  "translate",
] as const
export const CAPABILITY_SLOTS = CANONICAL_CAPABILITY_SLOTS
export const PROCESSING_CAPABILITY_SLOTS = CANONICAL_CAPABILITY_SLOTS

export const CapabilitySlotSchema = z.enum(CANONICAL_CAPABILITY_SLOTS)
export type CapabilitySlot = z.infer<typeof CapabilitySlotSchema>

export const ProviderDescriptorSchema = z
  .object({
    provider_id: z.string().trim().min(1).max(128),
    model_id: z.string().trim().min(1).max(256),
    slots: z.array(CapabilitySlotSchema).min(1).max(CANONICAL_CAPABILITY_SLOTS.length),
    region: z.string().trim().min(1).max(128).optional(),
    version: z.string().trim().min(1).max(128).optional(),
    endpoint: z.string().url().optional(),
    metadata: ProcessorMetadataSchema.optional(),
  })
  .strict()
  .superRefine((descriptor, context) => {
    if (new Set(descriptor.slots).size !== descriptor.slots.length) {
      context.addIssue({ code: "custom", message: "provider slots must be unique", path: ["slots"] })
    }
  })
export type ProviderDescriptor = z.infer<typeof ProviderDescriptorSchema>

export const ProcessingErrorKindSchema = z.enum([
  "validation",
  "provider",
  "timeout",
  "cancelled",
  "not_configured",
  "internal",
])
export type ProcessingErrorKind = z.infer<typeof ProcessingErrorKindSchema>

const ErrorCodeSchema = z.string().trim().min(1).max(96).regex(/^[a-z0-9][a-z0-9._:-]*$/)
const ErrorMessageSchema = z
  .string()
  .trim()
  .min(1)
  .max(512)
  .refine((message) => !/(?:authorization\s*[:=]\s*bearer\s+(?!\[redacted\])|bearer\s+(?!\[redacted\])[A-Za-z0-9._~-]{8,}|(?:api[_-]?key|password|passwd|secret|token)\s*[:=]\s*(?!\[redacted\])\S+)/i.test(message), {
    message: "processor error message contains secret-shaped material",
  })

export const SanitizedProcessorErrorSchema = z
  .object({
    kind: ProcessingErrorKindSchema,
    code: ErrorCodeSchema,
    message: ErrorMessageSchema,
    retryable: z.boolean().default(false),
    slot: CapabilitySlotSchema.optional(),
    provider_id: z.string().trim().min(1).max(128).optional(),
    details: ProcessorMetadataSchema.optional(),
  })
  .strict()
export type SanitizedProcessorError = z.infer<typeof SanitizedProcessorErrorSchema>

// `output` is an opaque product defined by the stage.
export const ProcessingOutcomeSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("success"),
      processing_id: ProcessingIdSchema,
      artifact_id: ProcessingArtifactIdSchema.optional(),
      provider: ProviderDescriptorSchema.optional(),
      output: z.unknown().optional(),
      warnings: z.array(z.string().trim().min(1).max(512)).max(100).optional(),
    })
    .strict(),
  z
    .object({ kind: z.literal("partial"), processing_id: ProcessingIdSchema.optional(), error: SanitizedProcessorErrorSchema.optional() })
    .strict(),
  z
    .object({ kind: z.literal("failed"), processing_id: ProcessingIdSchema.optional(), error: SanitizedProcessorErrorSchema })
    .strict(),
  z
    .object({ kind: z.literal("cancelled"), processing_id: ProcessingIdSchema.optional(), reason: z.string().trim().min(1).max(512).optional() })
    .strict(),
  z
    .object({ kind: z.literal("not_configured"), processing_id: ProcessingIdSchema.optional(), slot: CapabilitySlotSchema })
    .strict(),
])
export type ProcessingOutcome = z.infer<typeof ProcessingOutcomeSchema>

export function assertNever(value: never): never {
  throw new Error(`Unexpected processing contract variant: ${String(value)}`)
}

export function processingOutcomeIsCacheable(outcome: ProcessingOutcome): boolean {
  switch (outcome.kind) {
    case "success":
      return true
    case "partial":
    case "failed":
    case "cancelled":
    case "not_configured":
      return false
    default:
      return assertNever(outcome)
  }
}

export function processingOutcomeIsTerminal(outcome: ProcessingOutcome): boolean {
  switch (outcome.kind) {
    case "success":
    case "failed":
    case "cancelled":
    case "not_configured":
      return true
    case "partial":
      return false
    default:
      return assertNever(outcome)
  }
}

export const EvidenceOriginSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("entry"), entry_id: z.string().trim().min(1).max(256), version_id: z.string().trim().min(1).max(256) }).strict(),
  z.object({ kind: z.literal("capture"), capture_id: z.string().trim().min(1).max(256) }).strict(),
  z.object({ kind: z.literal("source"), source_id: z.string().trim().min(1).max(256) }).strict(),
  z.object({ kind: z.literal("artifact"), artifact_id: ProcessingArtifactIdSchema }).strict(),
  z.object({ kind: z.literal("web"), url: z.string().url() }).strict(),
])
export type EvidenceOrigin = z.infer<typeof EvidenceOriginSchema>

export const ProcessingTierSchema = z.enum(["knowledge", "memory", "footprint"])
export type ProcessingTier = z.infer<typeof ProcessingTierSchema>

export const WriteIntentSchema = z.enum(["append", "upsert", "publish", "propose", "confirm", "promote", "correct", "session"])
export type WriteIntent = z.infer<typeof WriteIntentSchema>

export const TierWriteIntentSchema = z.discriminatedUnion("tier", [
  z
    .object({
      tier: z.literal("knowledge"),
      intent: z.enum(["append", "upsert", "publish"]),
      idempotency_key: z.string().trim().min(1).max(256).optional(),
    })
    .strict(),
  z
    .object({
      tier: z.literal("memory"),
      intent: z.enum(["propose", "confirm", "promote", "correct"]),
      review_id: z.string().trim().min(1).max(256).optional(),
    })
    .strict()
    .superRefine((intent, context) => {
      if (intent.intent === "promote" && intent.review_id === undefined) {
        context.addIssue({ code: "custom", message: "memory promotion requires review_id", path: ["review_id"] })
      }
    }),
  z
    .object({
      tier: z.literal("footprint"),
      intent: z.literal("session"),
      tenant_id: z.string().trim().min(1).max(256),
      client_id: z.string().trim().min(1).max(256),
      session_id: z.string().trim().min(1).max(256),
      expires_at: z.string().datetime().optional(),
    })
    .strict(),
])
export type TierWriteIntent = z.infer<typeof TierWriteIntentSchema>

export function sanitizeProcessorError(error: unknown): SanitizedProcessorError {
  const message = error instanceof Error ? error.message : "processor failed"
  const sanitizedMessage = message
    .replace(/authorization\s*[:=]\s*bearer\s+\S+/gi, "authorization: [redacted]")
    .replace(/bearer\s+\S+/gi, "bearer [redacted]")
    .replace(/(?:api[_-]?key|password|passwd|secret|token)\s*[:=]\s*\S+/gi, "secret: [redacted]")
    .slice(0, 512)
    .trim()
  // Rate limits get their own code so that job_runs.error_code tells them apart from other processor failures. The
  // names follow the classification in catalog-runtime.ts (provider / provider_rate_limited).
  const rateLimited = error instanceof ProviderRateLimitError
  // Permanent failures must also be recognizable by error_code: they go straight to a terminal state without retries.
  //
  // A model quota that cannot fit this step will not change until the next month or a plan upgrade, so it is a
  // permanent failure.
  if (error instanceof ModelQuotaExceededError) {
    return SanitizedProcessorErrorSchema.parse({ kind: "validation", code: "quota_exceeded", message: error.jobMessage, retryable: false })
  }
  const permanent = error instanceof PermanentProcessingError
  if (permanent) {
    return SanitizedProcessorErrorSchema.parse({
      kind: "validation",
      code: "unsupported_input",
      message: sanitizedMessage.length > 0 ? sanitizedMessage : "unsupported input",
      retryable: false,
    })
  }
  return SanitizedProcessorErrorSchema.parse({
    kind: rateLimited ? "provider" : "internal",
    code: rateLimited ? "provider_rate_limited" : "processor_error",
    message: sanitizedMessage.length > 0 ? sanitizedMessage : "processor failed",
    retryable: rateLimited,
  })
}

/**
 * Whether a failure is permanent and must not be retried. True only for errors explicitly marked permanent; everything
 * else keeps the MAX_JOB_ATTEMPTS schedule. A wrong "permanent" loses content, a wrong "transient" only costs a few
 * seconds.
 */
export function isPermanentProcessorError(error: unknown): boolean {
  return error instanceof PermanentProcessingError || error instanceof ModelQuotaExceededError
}

export function parseProcessingOutcome(value: unknown): ProcessingOutcome {
  return ProcessingOutcomeSchema.parse(value)
}

export function parseProviderDescriptor(value: unknown): ProviderDescriptor {
  return ProviderDescriptorSchema.parse(value)
}

export function parseEvidenceOrigin(value: unknown): EvidenceOrigin {
  return EvidenceOriginSchema.parse(value)
}

export function parseTierWriteIntent(value: unknown): TierWriteIntent {
  return TierWriteIntentSchema.parse(value)
}

export function parseSanitizedProcessorError(value: unknown): SanitizedProcessorError {
  return SanitizedProcessorErrorSchema.parse(value)
}
