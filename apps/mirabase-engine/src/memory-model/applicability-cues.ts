/**
 * "Applies when" cues of a memory: the situations in which an assistant acting for the person should recall it, even
 * when the person never mentions it. "Book a restaurant for Friday" shares no word with "I am severely allergic to
 * peanuts", so neither words nor a plain embedding of the memory reliably connect the two; a cue such as "book a
 * restaurant" does. The idea is document expansion with predicted queries (doc2query), applied to memories: written
 * once per memory, read on every context request, so a model call at write time replaces one per request.
 *
 * Cues come from the writer (an agent or app that already understands the memory), bounded and normalized here. Without
 * them a memory comes only when the task shares its words or is close to its text, which in the evaluation found none
 * of the implicit needs. When the writer gives none, the cue stage after publish (`ingest/stage-cue.ts`) asks the
 * configured model for them with the prompt below, the one the evaluation's cues were written with. The writer's cues
 * always win: the stage never runs for a memory that has them.
 *
 * The prompt is zero-shot on purpose: an example situation would teach the model the evaluation's own cases
 * (`evals/proactive-recall-v1`), and the eval would then measure the examples.
 */

export const APPLICABILITY_CUES_PROMPT_VERSION = 1

/** At most this many cues are kept per memory, in the order given. */
export const MAX_APPLICABILITY_CUES = 24
/** Characters per cue. A cue is a short phrase; a sentence is cut, not kept. */
export const MAX_APPLICABILITY_CUE_CHARS = 60

export const APPLICABILITY_CUES_SYSTEM_PROMPT = [
  "You index one memory a person saved about themselves, so that an AI assistant acting for them recalls it when it matters, even if the person never mentions it.",
  "List the situations in which the assistant should recall this memory: the requests, tasks, plans, purchases, bookings, messages, schedules, places, people and times that make it relevant.",
  "Think about what the person would ask or say at that moment, not about the memory's own words.",
  "Rules:",
  "- 5 to 10 situations. Write each one twice, once in Chinese and once in English, as separate cues.",
  "- Each cue is a short phrase of 2 to 8 words that names an activity or request, not a sentence and not an explanation.",
  "- Do not copy names, numbers, dates, addresses or health details from the memory into the cues.",
  "- A memory that cannot affect any future action gets an empty list.",
  "Reply with ONE JSON object and nothing else: {\"cues\":[\"...\",\"...\"]}",
].join("\n")

export type ApplicabilityCueInput = { readonly kind: string; readonly text: string }

/** The user prompt: the memory's kind and text. Nothing about other memories or the person. */
export function applicabilityCuesUserPrompt(memory: ApplicabilityCueInput): string {
  return [`Kind: ${memory.kind}`, "Memory:", memory.text].join("\n")
}

/**
 * Bounds and normalizes cues from either source: whitespace collapsed, control characters removed, trimmed to
 * `MAX_APPLICABILITY_CUE_CHARS`, duplicates (case-insensitive) dropped, at most `MAX_APPLICABILITY_CUES` kept.
 */
export function normalizeApplicabilityCues(cues: readonly string[]): readonly string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of cues) {
    // Control characters (C0, DEL, C1) become spaces.
    const cleaned = Array.from(raw.replace(/[\u0000-\u001f\u007f-\u009f]+/gu, " ").replace(/\s+/gu, " ").trim())
      .slice(0, MAX_APPLICABILITY_CUE_CHARS).join("").trim()
    const key = cleaned.toLowerCase()
    if (cleaned.length === 0 || seen.has(key)) continue
    seen.add(key)
    out.push(cleaned)
    if (out.length === MAX_APPLICABILITY_CUES) break
  }
  return out
}

/**
 * Reads the model's reply. The JSON object may be wrapped in a code fence or surrounded by text; anything that is not
 * `{"cues": string[]}` yields `undefined`, so a bad reply is a failure the caller can retry, not an empty cue list
 * that would read as "this memory applies nowhere".
 */
export function parseApplicabilityCues(reply: string): readonly string[] | undefined {
  const start = reply.indexOf("{")
  const end = reply.lastIndexOf("}")
  if (start < 0 || end <= start) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(reply.slice(start, end + 1))
  } catch {
    return undefined
  }
  if (typeof parsed !== "object" || parsed === null || !("cues" in parsed)) return undefined
  const cues = (parsed as { readonly cues: unknown }).cues
  if (!Array.isArray(cues) || !cues.every((cue): cue is string => typeof cue === "string")) return undefined
  return normalizeApplicabilityCues(cues)
}
