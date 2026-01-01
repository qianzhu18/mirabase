import { hashFingerprintValue } from "./fingerprint.js"
import { hashBytes, hashParts } from "./lineage-hash.js"

type EnvMap = Readonly<Record<string, string | undefined>>

export type StageCacheDescriptor = {
  readonly provider: string
  readonly model: string
  readonly config: {
    readonly primary_base_url: string
    readonly primary_temperature: string
    readonly fallback_base_url: string
    readonly fallback_model: string
    readonly fallback_temperature: string
  }
}

export function llmStageCacheDescriptor(env: EnvMap): StageCacheDescriptor {
  return {
    provider: env["LLM_PROVIDER"]?.trim() || env["LLM_BASE_URL"]?.trim() || "not_configured",
    model: env["LLM_MODEL"]?.trim() || "not_configured",
    config: {
      primary_base_url: env["LLM_BASE_URL"]?.trim() ?? "",
      primary_temperature: env["LLM_TEMPERATURE"]?.trim() ?? "",
      fallback_base_url: env["LLM_FALLBACK_BASE_URL"]?.trim() ?? "",
      fallback_model: env["LLM_FALLBACK_MODEL"]?.trim() ?? "",
      fallback_temperature: env["LLM_FALLBACK_TEMPERATURE"]?.trim() ?? "",
    },
  }
}

export function stageCacheFingerprint(input: {
  readonly stage: string
  readonly source: unknown
  readonly prompt: string
  readonly schema: string
  readonly descriptor: StageCacheDescriptor
  readonly correction: string
  readonly timezone: string
}): string {
  return hashParts([
    "stage-cache-fingerprint-v1",
    input.stage,
    hashFingerprintValue(input.source),
    hashBytes(input.prompt),
    hashBytes(input.schema),
    hashBytes(input.descriptor.provider),
    hashBytes(input.descriptor.model),
    hashFingerprintValue(input.descriptor.config),
    hashBytes(input.correction),
    hashBytes(input.timezone),
  ])
}
