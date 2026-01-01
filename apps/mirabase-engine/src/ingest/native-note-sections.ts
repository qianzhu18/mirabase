import { chunkSpans } from "@mirabase/chunking"

/**
 * The note and each image are never merged into one citation chunk; positions remain character ranges in the parent
 * document's text.
 */
export function nativeNoteChunkSpans(
	content: string,
	meta: Record<string, unknown> | null,
): ReturnType<typeof chunkSpans> | undefined {
	const sections = meta?.["native_note_sections"]
	if (!Array.isArray(sections) || sections.length < 1 || sections.length > 21)
		return undefined
	const spans: Array<ReturnType<typeof chunkSpans>[number]> = []
	let cursor = 0
	for (const section of sections) {
		if (
			typeof section !== "object" ||
			section === null ||
			Array.isArray(section)
		)
			return undefined
		const { start, end } = section as Record<string, unknown>
		if (
			typeof start !== "number" ||
			typeof end !== "number" ||
			!Number.isSafeInteger(start) ||
			!Number.isSafeInteger(end) ||
			start < cursor ||
			end <= start ||
			end > content.length ||
			content.slice(cursor, start).trim()
		)
			return undefined
		for (const span of chunkSpans(content.slice(start, end)))
			spans.push({ ...span, start: span.start + start, end: span.end + start })
		cursor = end
	}
	if (content.slice(cursor).trim()) return undefined
	return spans
}
