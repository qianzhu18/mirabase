import { createHash } from "node:crypto"

import { countContextTokens } from "../adapters/context-tokenizer.js"
import { oneLine } from "./memory-index.js"

/**
 * The profile of a Space: a sectioned view of memories that already exist. Nothing here is stored and nothing is
 * written by a model: every line is one memory, addressed by the id `GET /v2/memories/{id}` takes, so correcting,
 * forgetting or reviewing a line is the existing memory command and where a line came from is
 * `GET /v2/memories/{id}/provenance`.
 *
 * Pure functions only: which memories the caller can read is decided in `cloud-api/profile-view.ts`. The same input
 * gives the same sections, the same bytes and the same ETag: no clock, no reader, no scores.
 */

export const PROFILE_SECTIONS = ["identity", "preferences", "goals", "ways_of_working", "relationships"] as const
export type ProfileSection = (typeof PROFILE_SECTIONS)[number]

const TITLES: Readonly<Record<ProfileSection, string>> = {
  identity: "Identity",
  preferences: "Preferences",
  goals: "Goals",
  ways_of_working: "Ways of working",
  relationships: "Relationships",
}

export const PROFILE_DEFAULT_TOKENS = 600
export const PROFILE_MAX_TOKENS = 2_000

/** Categories of a single-valued attribute of the user that name another person. Anything else is not guessed. */
const PERSON_CATEGORIES: ReadonlySet<string> = new Set([
  "person", "people", "family", "family_member", "relative", "partner", "spouse", "friend", "colleague", "coworker",
  "manager", "relationship",
])

export type ProfileCandidate = {
  readonly kind: string
  /** `facts.status` of a distilled fact (`planned`, `active`, …); absent for a memory written directly. */
  readonly lifecycle?: string | undefined
  /** Name and object category of the memory's current single-valued attribute of the user, when it has one. */
  readonly attribute?: string | undefined
  readonly attributeCategory?: string | undefined
}

/**
 * The section of a memory, or none. First match wins:
 *
 * | section           | memories                                                                     |
 * |-------------------|------------------------------------------------------------------------------|
 * | `relationships`   | a single-valued attribute of the user whose object category names a person   |
 * | `identity`        | kind `profile`, or any other single-valued attribute of the user             |
 * | `preferences`     | kind `preference`                                                            |
 * | `goals`           | kind `commitment`, or kind `task` still `planned`                            |
 * | `ways_of_working` | kind `workflow` or `lesson`                                                  |
 *
 * A wrong kind puts a line in another section; it never drops or invents one.
 */
export function profileSectionOf(memory: ProfileCandidate): ProfileSection | undefined {
  if (memory.attribute !== undefined && PERSON_CATEGORIES.has((memory.attributeCategory ?? "").trim().toLowerCase())) return "relationships"
  if (memory.kind === "profile") return "identity"
  if (memory.kind === "preference") return "preferences"
  if (memory.kind === "commitment" || (memory.kind === "task" && memory.lifecycle === "planned")) return "goals"
  if (memory.kind === "workflow" || memory.kind === "lesson") return "ways_of_working"
  return memory.attribute === undefined ? undefined : "identity"
}

/** Kinds that can enter a section by kind alone; the read filters on them before it looks at attributes. */
export const PROFILE_KINDS = ["profile", "preference", "commitment", "task", "workflow", "lesson"] as const

export type ProfileItem = {
  readonly id: string
  readonly text: string
  readonly kind: string
  /** `stated`: distilled from the source's own words. `written`: a memory written directly by a person or an agent. */
  readonly basis: "stated" | "written"
  readonly status: "confirmed" | "candidate"
  readonly attribute?: string
  readonly valid_from?: string
  /** The value this one replaced, when the caller can read it. */
  readonly replaces?: { readonly id: string; readonly text: string }
  /** Distinct source entries, readable by the caller, that state this line. */
  readonly sources: number
  /** The quote is no longer in the source's current version and the next distillation has not settled it yet. */
  readonly stale?: true
}

export type ProfileSectionView = { readonly name: ProfileSection; readonly title: string; readonly items: readonly ProfileItem[] }

export type RankedProfileItem = ProfileItem & { readonly section: ProfileSection; readonly created_at: string; readonly updated_at: string }

/** Within a section: written by hand first, then more sources, then newer, then id. */
function byPriority(left: RankedProfileItem, right: RankedProfileItem): number {
  return Number(right.basis === "written") - Number(left.basis === "written")
    || right.sources - left.sources
    || right.created_at.localeCompare(left.created_at)
    || left.id.localeCompare(right.id)
}

function viewOf({ section: _section, created_at: _created, updated_at: _updated, ...item }: RankedProfileItem): ProfileItem {
  return item
}

function sectionsOf(items: readonly RankedProfileItem[], wanted: readonly ProfileSection[]): readonly ProfileSectionView[] {
  return wanted.flatMap((name) => {
    const inSection = items.filter((item) => item.section === name)
    return inSection.length === 0 ? [] : [{ name, title: TITLES[name], items: inSection.map(viewOf) }]
  })
}

/**
 * The profile as text for a prompt: one line per memory, line breaks collapsed, text never cut (a cut could drop a
 * negation); the reference table maps each `[pN]` to a memory id.
 */
export function renderProfileMarkdown(sections: readonly {
  readonly title: string
  readonly items: readonly { readonly id: string; readonly text: string; readonly status: string; readonly stale?: true | undefined }[]
}[]): string {
  const blocks: string[] = ["# Profile"]
  const references: string[] = []
  for (const section of sections) {
    const lines = section.items.map((item) => {
      references.push(`[p${String(references.length + 1)}]: ${item.id}`)
      const marks = [...(item.status === "candidate" ? ["unconfirmed"] : []), ...(item.stale === true ? ["source changed"] : [])]
      return `- ${oneLine(item.text)}${marks.length === 0 ? "" : ` (${marks.join(", ")})`} [p${String(references.length)}]`
    })
    blocks.push(`## ${section.title}\n\n${lines.join("\n")}`)
  }
  if (references.length > 0) blocks.push(`## References\n\n${references.join("\n")}`)
  return `${blocks.join("\n\n")}\n`
}

export type CompiledProfile = {
  readonly sections: readonly ProfileSectionView[]
  readonly markdown: string
  /** Tokens of `markdown`, the form that goes into a prompt. */
  readonly tokens: number
  readonly truncated: boolean
  readonly etag: string
  readonly updated_at?: string
}

/**
 * Orders the lines, keeps what fits `maxTokens` and renders. A line that does not fit is left out whole and the rest
 * of its section and the later sections are still tried, so one long line does not hide short ones. The work is linear
 * in the number of lines: this runs on the request path for up to a few hundred of them.
 */
export function compileProfile(
  items: readonly RankedProfileItem[],
  options: { readonly sections?: readonly ProfileSection[] | undefined; readonly maxTokens?: number | undefined } = {},
): CompiledProfile {
  const wanted = PROFILE_SECTIONS.filter((name) => options.sections === undefined || options.sections.includes(name))
  const ordered = wanted.flatMap((name) => items.filter((item) => item.section === name).sort(byPriority))
  const budget = options.maxTokens ?? PROFILE_DEFAULT_TOKENS
  // Each line is counted once: its own text and its reference line, with room for the largest reference number. The
  // sum is checked against the real rendering below, so an estimate that runs low only costs the last lines.
  const widest = `[p${String(ordered.length)}]`
  const frame = (titles: readonly string[]): number =>
    countContextTokens(`# Profile\n\n${titles.map((title) => `## ${title}\n\n`).join("")}## References\n\n`)
  const kept: RankedProfileItem[] = []
  const opened = new Set<ProfileSection>()
  let used = 0
  for (const item of ordered) {
    const line = countContextTokens(`- ${oneLine(item.text)} (unconfirmed, source changed) ${widest}\n${widest}: ${item.id}\n`)
    const titles = [...new Set([...opened, item.section])].map((name) => TITLES[name])
    if (frame(titles) + used + line > budget) continue
    kept.push(item)
    opened.add(item.section)
    used += line
  }
  let sections = sectionsOf(kept, wanted)
  let markdown = renderProfileMarkdown(sections)
  while (kept.length > 0 && countContextTokens(markdown) > budget) {
    kept.pop()
    sections = sectionsOf(kept, wanted)
    markdown = renderProfileMarkdown(sections)
  }
  const updatedAt = kept.map((item) => item.updated_at).sort().at(-1)
  return {
    sections, markdown, tokens: countContextTokens(markdown), truncated: kept.length < ordered.length,
    etag: `"pf1.${createHash("sha256").update(JSON.stringify(sections), "utf8").digest("hex")}"`,
    ...(updatedAt === undefined ? {} : { updated_at: updatedAt }),
  }
}
