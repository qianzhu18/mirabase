import { z } from "zod"

export type ProcessorMetadataValue =
  | string
  | number
  | boolean
  | null
  | readonly ProcessorMetadataValue[]
  | { readonly [key: string]: ProcessorMetadataValue }

const SECRET_KEY_PATTERN = /(?:api[_-]?key|authorization|bearer|access[_-]?token|refresh[_-]?token|password|passwd|secret|credential|private[_-]?key)/i
const SECRET_VALUE_PATTERN = /(?:authorization\s*[:=]\s*bearer\s+|bearer\s+[A-Za-z0-9._~-]{8,}|(?:api[_-]?key|password|passwd|secret|token)\s*[:=]\s*\S+)/i

function isSafeProcessorMetadata(value: unknown, seen: Set<object>): value is ProcessorMetadataValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return typeof value !== "string" || !SECRET_VALUE_PATTERN.test(value)
  }
  if (typeof value === "number") return Number.isFinite(value)
  if (typeof value !== "object") return false
  if (seen.has(value)) return false
  seen.add(value)
  if (Array.isArray(value)) {
    const safe = value.every((item: unknown) => isSafeProcessorMetadata(item, seen))
    seen.delete(value)
    return safe
  }
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) {
    seen.delete(value)
    return false
  }
  const safe = Object.entries(value).every(([key, nested]) => {
    if (SECRET_KEY_PATTERN.test(key)) return false
    return isSafeProcessorMetadata(nested, seen)
  })
  seen.delete(value)
  return safe
}

export const ProcessorMetadataSchema = z.custom<ProcessorMetadataValue>(
  (value: unknown): value is ProcessorMetadataValue => isSafeProcessorMetadata(value, new Set<object>()),
  { message: "processor metadata contains a secret-shaped key or value" },
)

export function parseProcessorMetadata(value: unknown): ProcessorMetadataValue {
  return ProcessorMetadataSchema.parse(value)
}

export function isSafeProcessorMetadataValue(value: unknown): value is ProcessorMetadataValue {
  return isSafeProcessorMetadata(value, new Set<object>())
}
