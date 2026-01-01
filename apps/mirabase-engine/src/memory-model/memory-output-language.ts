/**
 * The language distilled memories are written in (`memory_output_language` on a conversation ingest).
 *
 * The accepted shape is deliberately narrow: a language, optionally a script, optionally a region (`en`, `zh-CN`,
 * `zh-Hant-TW`, `es-419`). Variants, extensions and private-use subtags name nothing a distiller can act on, and a
 * free-form value would be text placed in a prompt. The language itself must be one the runtime has a name for, so a
 * well-formed tag for no language (`xx`) is refused instead of silently ignored.
 */
const TAG_SHAPE = /^[A-Za-z]{2,3}(?:-[A-Za-z]{4})?(?:-(?:[A-Za-z]{2}|[0-9]{3}))?$/u

export const MEMORY_OUTPUT_LANGUAGE_MAX_CHARS = 12

const languageNames = new Intl.DisplayNames(["en"], { type: "language", fallback: "none" })

function languageName(tag: string): string | undefined {
  try {
    return languageNames.of(tag)
  } catch {
    return undefined
  }
}

/** The canonical tag (`ZH-cn` → `zh-CN`), or `undefined` when the value is not an accepted language tag. */
export function canonicalMemoryOutputLanguage(raw: string): string | undefined {
  if (raw.length > MEMORY_OUTPUT_LANGUAGE_MAX_CHARS || !TAG_SHAPE.test(raw)) return undefined
  let canonical: string | undefined
  try {
    canonical = Intl.getCanonicalLocales(raw)[0]
  } catch {
    return undefined
  }
  // Canonicalisation may rewrite a deprecated tag into a longer form; only tags of the accepted shape are stored.
  if (canonical === undefined || !TAG_SHAPE.test(canonical)) return undefined
  const language = canonical.split("-")[0]
  if (language === undefined || languageName(language) === undefined || languageName(canonical) === undefined) return undefined
  return canonical
}

/**
 * The line appended to the distiller's user-side prompt. `tag` is a stored canonical tag; one the runtime no longer
 * names yields no line, which is the default behaviour.
 */
export function memoryOutputLanguageInstruction(tag: string): string | undefined {
  const name = canonicalMemoryOutputLanguage(tag) === undefined ? undefined : languageName(tag)
  if (name === undefined) return undefined
  return `Output language: write the statement of every fact in ${name} (${tag}), whatever language the events are in. ` +
    "Copy each source quote exactly as it appears in the events, without translating it, and keep names of people, places and products " +
    "in their original form. This does not change the output format or any other rule you were given."
}
