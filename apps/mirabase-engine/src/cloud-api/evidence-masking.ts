import { redactContentSecrets } from "./content-secrets.js"

/**
 * Evidence text as it leaves the process: with `MIRABASE_ANSWER_MASK_SECRETS` on, credential-shaped values
 * (`content-secrets.ts`, the same narrow rules as `redact_secrets` at write time) are replaced. **On by default**
 * (`answerMasksSecrets` in `memory/capability-switches.ts`): a credential in stored text does not reach the answer
 * model, a citation or rendered context unless the deployment sets the switch to `off` (for example where a question
 * may legitimately ask for the caller's own Wi-Fi password). `evidence-masking.test.ts` pins the default.
 */
export function maskedEvidenceText(text: string, mask: boolean): string {
  return mask ? redactContentSecrets(text).text : text
}

/**
 * Fields of memory and fact responses that carry stored text: statements, quotes and the text around a quote, rendered
 * Markdown, and the name and description of a knowledge topic (`label`, `description`: written by a model from the
 * topic's facts, so they can repeat a value). Ids, cursors, times, paths and kinds are never masked (a cursor is base64
 * and could look like a JWT).
 */
const MEMORY_TEXT_FIELDS: ReadonlySet<string> = new Set([
  "text", "statement", "quote", "window_before", "window_after", "markdown", "summary", "label", "description",
])

/**
 * A memory or fact response as it leaves the process: credentials are masked in it as in answers and context.
 * Distillation keeps codes and identifiers verbatim (`prompts/fact-extraction.ts`), so every read that returns memory
 * text masks it here with the one definition of a credential (`content-secrets.ts`), under the same switch as answer
 * and context (`MIRABASE_ANSWER_MASK_SECRETS`, on by default). A code that is not credential-shaped (a renewal code, an
 * error code) is returned as stored.
 *
 * Walks plain objects and arrays and masks the string values of `MEMORY_TEXT_FIELDS` and of `quotes` arrays. Returns
 * the value unchanged when `mask` is false.
 */
export function maskedMemoryJson<T>(value: T, mask: boolean): T {
  if (!mask) return value
  return maskValue(value, undefined) as T
}

function maskValue(value: unknown, key: string | undefined): unknown {
  if (typeof value === "string") return key !== undefined && MEMORY_TEXT_FIELDS.has(key) ? redactContentSecrets(value).text : value
  if (Array.isArray(value)) return value.map((item) => maskValue(item, key === "quotes" ? "quote" : undefined))
  if (value === null || typeof value !== "object" || value instanceof Date) return value
  return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, maskValue(item, name)]))
}

/** Rendered memory text (`MEMORY.md`, `RECENT.md`, `PROFILE.md`, `INDEX.md`) under the same rule. */
export function maskedMemoryMarkdown(text: string, mask: boolean): string {
  return maskedEvidenceText(text, mask)
}
