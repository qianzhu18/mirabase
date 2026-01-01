import { z } from "zod"

/** Provider-neutral capture hints. No vendor IDs or arbitrary provider options. */
export const AsrHintsSchema = z.object({
  language: z.string().regex(/^[a-z]{2,3}$/u).optional(),
  vocabulary: z.array(z.string().trim().min(1).max(128)).max(50).optional(),
}).strict()
export type AsrHints = z.infer<typeof AsrHintsSchema>
export const ASR_HINTS_ENV = "MIRABASE_ASR_HINTS"

export function asrHintsFromEnv(env: Readonly<Record<string, string | undefined>>): AsrHints | undefined {
  const raw = env[ASR_HINTS_ENV]
  if (!raw) return undefined
  try { return AsrHintsSchema.parse(JSON.parse(raw)) }
  catch { throw new Error("Invalid ASR hints") }
}
