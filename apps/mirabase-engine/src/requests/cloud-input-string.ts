import { z } from "zod"

export type CloudInputStringNormalization = "preserve" | "trim"
export type CloudInputStringMinimum = "allow-empty" | "nonempty"

function hasAtMostCodePoints(value: string, maximum: number): boolean {
  if (value.length <= maximum) return true

  let count = 0
  for (const _codePoint of value) {
    count += 1
    if (count > maximum) return false
  }
  return true
}

/**
 * Parses a bounded Cloud request string in wire order: raw maximum first,
 * optional normalization second, then the normalized minimum. Trimming and
 * preserving cannot increase code-point count, so the raw maximum is also the
 * normalized maximum without a second scan of large content.
 */
export function cloudInputString(
  maximumCodePoints: number,
  normalization: CloudInputStringNormalization,
  minimum: CloudInputStringMinimum,
) {
  const maximumMessage = `Must contain at most ${maximumCodePoints} Unicode code points`

  return z.string()
    .refine(
      (value) => hasAtMostCodePoints(value, maximumCodePoints),
      { message: maximumMessage },
    )
    .transform((value) => normalization === "trim" ? value.trim() : value)
    .refine(
      (value) => minimum === "allow-empty" || value.length > 0,
      { message: "Must not be empty" },
    )
}
