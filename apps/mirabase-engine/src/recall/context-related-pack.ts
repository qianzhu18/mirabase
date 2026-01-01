import type { ContextItem, ContextRelated } from "../contracts/context-contract.js"
import { countContextTokens } from "../adapters/context-tokenizer.js"
import type { RelatedCandidate } from "./context-related.js"
import { contextLocations } from "./context-passages.js"

const sentences = new Intl.Segmenter("und", { granularity: "sentence" })

export function relatedCards(items: readonly ContextItem[], candidates: readonly RelatedCandidate[], budget: number): ContextRelated[] {
  const cards: ContextRelated[] = []
  const used = new Set(items.map(item => item.entry_id))
  for (const { hit, why, forEntryId, forVersionId } of candidates) {
    if (used.has(hit.entry_id)) continue
    const seed = items.find(item => item.entry_id === forEntryId && item.version_id === forVersionId)
    if (seed === undefined) continue
    const summary = hit.context?.summary?.trim()
    const text = summary || hit.context?.content || hit.text
    const one_line = sentences.segment(text)[Symbol.iterator]().next().value?.segment.trim()
    if (!one_line) continue
    const locators = summary ? undefined : contextLocations({ hit, text, start: 0 }, one_line)
    const card: ContextRelated = { entry_id: hit.entry_id, version_id: hit.version_id, title: hit.title ?? "", one_line,
      why, for_citation_id: seed.citation_id,
      ...(locators === undefined ? {} : { locator: locators[0]!, locators }),
      ...(hit.context?.noteOf === undefined ? {} : { note_of: hit.context.noteOf }) }
    if (countContextTokens(JSON.stringify([...cards, card])) > Math.floor(budget * 0.15)) continue
    cards.push(card); used.add(hit.entry_id)
  }
  return cards
}
