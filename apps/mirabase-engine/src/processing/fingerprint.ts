import { z } from "zod"

import { hashBytes, hashParts } from "./lineage-hash.js"

const IdentifierSchema = z.string().trim().min(1).max(256)
const SecretKeyPattern = /(?:api[_-]?key|password|secret|token)/i

const ProcessorFingerprintSchema = z
  .object({
    prompt: z.string().max(1_000_000).optional(),
    schema: z.string().max(1_000_000).optional(),
    provider_id: IdentifierSchema.optional(),
    provider_version: IdentifierSchema.optional(),
    model_id: IdentifierSchema.optional(),
    config: z.record(z.string(), z.json()).optional(),
  })
  .strict()
  .superRefine((value, context) => {
    for (const key of Object.keys(value.config ?? {})) {
      if (SecretKeyPattern.test(key)) {
        context.addIssue({
          code: "custom",
          message: "processor config must not contain secrets",
          path: ["config", key],
        })
      }
    }
  })

function timezoneIsValid(value: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: value }).format(new Date(0))
    return true
  } catch (error) {
    if (error instanceof RangeError) return false
    throw error
  }
}

export const ReprocessRequestSchema = z
  .object({
    idempotency_key: IdentifierSchema,
    source_version_id: IdentifierSchema.optional(),
    normalize: ProcessorFingerprintSchema.optional(),
    index: ProcessorFingerprintSchema.optional(),
    correction: z.string().max(1_000_000).optional(),
    timezone: z.string().trim().min(1).max(128).refine(timezoneIsValid, "invalid IANA timezone").optional(),
  })
  .strict()

export type ReprocessRequest = z.infer<typeof ReprocessRequestSchema>

export const FINGERPRINT_COMPONENTS = [
  "source_bytes",
  "source_artifact",
  "normalize_prompt",
  "normalize_schema",
  "normalize_provider",
  "normalize_model",
  "normalize_config",
  "index_prompt",
  "index_schema",
  "index_provider",
  "index_model",
  "index_config",
  "correction",
  "timezone",
] as const

export type FingerprintComponent = (typeof FINGERPRINT_COMPONENTS)[number]
export type FingerprintComponentHashes = Readonly<Record<FingerprintComponent, string>>

const HashSchema = z.string().regex(/^[0-9a-f]{64}$/)
const FingerprintComponentHashesSchema = z
  .object({
    source_bytes: HashSchema,
    source_artifact: HashSchema,
    normalize_prompt: HashSchema,
    normalize_schema: HashSchema,
    normalize_provider: HashSchema,
    normalize_model: HashSchema,
    normalize_config: HashSchema,
    index_prompt: HashSchema,
    index_schema: HashSchema,
    index_provider: HashSchema,
    index_model: HashSchema,
    index_config: HashSchema,
    correction: HashSchema,
    timezone: HashSchema,
  })
  .strict()

export function parseFingerprintComponentHashes(value: unknown): FingerprintComponentHashes {
  return FingerprintComponentHashesSchema.parse(value)
}

type JsonValue = z.infer<ReturnType<typeof z.json>>

function canonicalJson(value: JsonValue): string {
  if (value === null) return "null"
  if (typeof value === "string") return `string:${value.length}:${value}`
  if (typeof value === "number") return `number:${String(value)}`
  if (typeof value === "boolean") return value ? "boolean:true" : "boolean:false"
  if (Array.isArray(value)) return `array:[${value.map(canonicalJson).join(",")}]`
  const fields: string[] = []
  for (const key of Object.keys(value).sort()) {
    const item = value[key]
    if (item === undefined) throw new TypeError(`JSON object field ${key} is undefined`)
    fields.push(`${key.length}:${key}=${canonicalJson(item)}`)
  }
  return `object:{${fields.join(",")}}`
}

function hashJson(value: JsonValue): string {
  return hashBytes(canonicalJson(value))
}

export function hashFingerprintValue(value: unknown): string {
  return hashJson(z.json().parse(value))
}

type SourceFingerprint = {
  readonly bytesHash: string
  readonly artifactHash: string
}

export type ProcessingFingerprint = {
  readonly cacheKey: string
  readonly sourceHash: string
  readonly components: FingerprintComponentHashes
}

export function processingFingerprint(
  request: ReprocessRequest,
  source: SourceFingerprint,
  embedderModel: string,
): ProcessingFingerprint {
  const normalize = request.normalize
  const index = request.index
  // Bump this default version when the output of the built-in parser changes: the cache key changes with it, so a later
  // reprocess parses again and does not reuse an old result. It is used only when reprocess is called and triggers no
  // rerun by itself.
  const normalizeProvider = {
    id: normalize?.provider_id ?? "mirabase-parser",
    version: normalize?.provider_version ?? "2",
  }
  const indexProvider = {
    id: index?.provider_id ?? "mirabase-embedder",
    version: index?.provider_version ?? "1",
  }
  const components: FingerprintComponentHashes = {
    source_bytes: source.bytesHash,
    source_artifact: source.artifactHash,
    normalize_prompt: hashBytes(normalize?.prompt ?? "normalize-prompt-v1"),
    normalize_schema: hashBytes(normalize?.schema ?? "document-schema-v1"),
    normalize_provider: hashJson(normalizeProvider),
    normalize_model: hashBytes(normalize?.model_id ?? "builtin-parser"),
    normalize_config: hashJson(normalize?.config ?? {}),
    index_prompt: hashBytes(index?.prompt ?? "embedding-prompt-v1"),
    index_schema: hashBytes(index?.schema ?? "embedding-schema-v1"),
    index_provider: hashJson(indexProvider),
    index_model: hashBytes(index?.model_id ?? embedderModel),
    index_config: hashJson(index?.config ?? {}),
    correction: hashBytes(request.correction ?? ""),
    timezone: hashBytes(request.timezone ?? "UTC"),
  }
  return {
    cacheKey: hashParts(["processing-fingerprint-v1", ...FINGERPRINT_COMPONENTS.map((key) => components[key])]),
    sourceHash: source.bytesHash,
    components,
  }
}

export function reprocessRequestHash(request: ReprocessRequest): string {
  return hashParts([
    "reprocess-options-v1",
    request.source_version_id ?? "",
    request.normalize?.prompt ?? "",
    request.normalize?.schema ?? "",
    request.normalize?.provider_id ?? "",
    request.normalize?.provider_version ?? "",
    request.normalize?.model_id ?? "",
    hashJson(request.normalize?.config ?? {}),
    request.index?.prompt ?? "",
    request.index?.schema ?? "",
    request.index?.provider_id ?? "",
    request.index?.provider_version ?? "",
    request.index?.model_id ?? "",
    hashJson(request.index?.config ?? {}),
    request.correction ?? "",
    request.timezone ?? "",
  ])
}
