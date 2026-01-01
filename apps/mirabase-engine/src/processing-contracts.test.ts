import { describe, expect, test } from "vitest"

import {
  CANONICAL_CAPABILITY_SLOTS,
  CapabilitySlotSchema,
  EvidenceOriginSchema,
  ProcessingCitationAnchorSchema,
  ProcessingIdSchema,
  ProcessingOutcomeSchema,
  ProviderDescriptorSchema,
  ProviderRateLimitError,
  SanitizedProcessorErrorSchema,
  TierWriteIntentSchema,
  parseProcessingId,
  processingOutcomeIsCacheable,
  sanitizeProcessorError,
} from "./processing-contracts.js"

describe("processing contracts", () => {
  test("accepts a stable processing id and rejects whitespace", () => {
    const parsed = parseProcessingId("run:01")

    expect(parsed).toBe("run:01")
    expect(ProcessingIdSchema.safeParse("run 01").success).toBe(false)
  })

  test("accepts only the canonical capability slots", () => {
    expect(CANONICAL_CAPABILITY_SLOTS).toEqual([
      "structured_text_vision",
      "embedding",
      "rerank",
      "web_extract",
      "ocr",
      "asr",
      "language_detect",
      "translate",
    ])
    expect(CapabilitySlotSchema.safeParse("ocr").success).toBe(true)
    expect(CapabilitySlotSchema.safeParse("speech_to_text").success).toBe(false)
  })

  test("accepts a redacted provider descriptor and rejects secret metadata", () => {
    const descriptor = {
      provider_id: "provider:openai",
      model_id: "model:gpt-vision",
      slots: ["structured_text_vision", "ocr"],
      region: "eu",
      metadata: { quality_tier: "configured", limits: { max_tokens: 4096 } },
    }

    expect(ProviderDescriptorSchema.safeParse(descriptor).success).toBe(true)
    expect(
      ProviderDescriptorSchema.safeParse({
        ...descriptor,
        metadata: { nested: [{ Authorization: "Bearer do-not-store" }] },
      }).success,
    ).toBe(false)
  })

  test("accepts terminal and non-terminal processing outcomes", () => {
    const provider = {
      provider_id: "provider:local",
      model_id: "model:v1",
      slots: ["embedding"],
    }
    const success = ProcessingOutcomeSchema.parse({
      kind: "success",
      processing_id: "run:1",
      artifact_id: "artifact:1",
      provider,
    })
    const notConfigured = ProcessingOutcomeSchema.parse({ kind: "not_configured", slot: "embedding" })

    expect(processingOutcomeIsCacheable(success)).toBe(true)
    expect(processingOutcomeIsCacheable(notConfigured)).toBe(false)
    expect(ProcessingOutcomeSchema.safeParse({ kind: "not_configured", slot: "invalid" }).success).toBe(false)
  })

  test("requires immutable evidence origins", () => {
    expect(
      EvidenceOriginSchema.safeParse({ kind: "entry", entry_id: "entry:1", version_id: "version:1" }).success,
    ).toBe(true)
    expect(EvidenceOriginSchema.safeParse({ kind: "web", url: "https://example.com/a" }).success).toBe(true)
    expect(EvidenceOriginSchema.safeParse({ kind: "entry", entry_id: "entry:1" }).success).toBe(false)
  })

  test("enforces tier-specific write intents and footprint scope", () => {
    expect(TierWriteIntentSchema.safeParse({ tier: "knowledge", intent: "publish" }).success).toBe(true)
    expect(TierWriteIntentSchema.safeParse({ tier: "memory", intent: "promote", review_id: "review:1" }).success).toBe(true)
    expect(
      TierWriteIntentSchema.safeParse({
        tier: "footprint",
        intent: "session",
        tenant_id: "tenant:1",
        client_id: "client:1",
        session_id: "session:1",
      }).success,
    ).toBe(true)
    expect(TierWriteIntentSchema.safeParse({ tier: "footprint", intent: "publish" }).success).toBe(false)
  })

  test("round-trips typed citation anchors and rejects invalid ranges", () => {
    const anchors = [
      { kind: "entry", entry_id: "entry:1", version_id: "version:1" },
      { kind: "chunk", entry_id: "entry:1", version_id: "version:1", chunk_id: "chunk:1", start: 0, end: 4 },
      { kind: "artifact", artifact_id: "artifact:1" },
      { kind: "source-span", source_id: "source:1", start: 2, end: 7 },
      { kind: "web-link", url: "https://example.com/a" },
      { kind: "pdf-page", artifact_id: "artifact:pdf", page: 1, box: { x: 0.1, y: 0.2, width: 0.5, height: 0.4 } },
      { kind: "image-region", artifact_id: "artifact:image", x: 0.1, y: 0.2, width: 0.5, height: 0.4 },
      { kind: "audio-time-range", artifact_id: "artifact:audio", start_ms: 0, end_ms: 1200 },
      { kind: "dom-locator", artifact_id: "artifact:dom", snapshot_hash: "sha256:abc", selector: "main p" },
    ] as const

    for (const anchor of anchors) {
      expect(ProcessingCitationAnchorSchema.safeParse(anchor).success).toBe(true)
    }
    expect(
      ProcessingCitationAnchorSchema.safeParse({ kind: "source-span", source_id: "source:1", start: 8, end: 3 }).success,
    ).toBe(false)
  })

  test("sanitizes processor errors without retaining bearer material", () => {
    const sanitized = sanitizeProcessorError(new Error("request failed: Authorization: Bearer secret-value"))

    expect(SanitizedProcessorErrorSchema.safeParse(sanitized).success).toBe(true)
    expect(sanitized.message).not.toContain("secret-value")
    expect(
      SanitizedProcessorErrorSchema.safeParse({
        kind: "provider",
        code: "upstream",
        message: "failed",
        details: { password: "secret-value" },
      }).success,
    ).toBe(false)
  })

  test("codes rate limits apart from any other processor failure", () => {
    // A rate limit must get its own job_runs.error_code, not the generic processor_error.
    const rateLimited = sanitizeProcessorError(
      new ProviderRateLimitError("dashscope embed failed (429)", undefined),
    )
    const ordinary = sanitizeProcessorError(new Error("parser blew up"))

    expect(rateLimited.kind).toBe("provider")
    expect(rateLimited.code).toBe("provider_rate_limited")
    expect(rateLimited.retryable).toBe(true)
    expect(ordinary.code).toBe("processor_error")
    expect(ordinary.retryable).toBe(false)
  })
})
