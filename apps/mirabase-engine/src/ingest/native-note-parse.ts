import type { ParsedDocument } from "@mirabase/document-parsing"
import type { Engine } from "../engine.js"
import { decodeNativeNote, nativeNoteMetadata } from "../entries/native-note.js"
import { CONTENT_MAX_CHARS } from "../contract.js"
import { PermanentProcessingError } from "../processing-contracts/permanent.js"
import { isMirabaseAnswerSelfReference } from "../processing/source-quality.js"

/**
 * Image recognition belongs to the parent version. The note and the text of every image go into one document; never
 * create a separate visible or hidden entry for them.
 */
export async function parseNativeNote(
	engine: Engine,
	bytes: Uint8Array,
): Promise<ParsedDocument> {
	const note = decodeNativeNote(bytes)
	let content = note.text
	const lines: Record<string, unknown>[] = []
	const sections: { start: number; end: number; asset_id?: string; self_reference?: true }[] = note
		.text.length
		? [{ start: 0, end: note.text.length }]
		: []
	for (const image of note.images) {
		const parsed = await engine.parsers.parseImage({
			bytes: image.bytes,
			filename: image.file_name,
			mime: image.media_type,
		})
		if (!parsed.content.trim()) continue
		const separator = content.length ? "\n\n" : ""
		const offset = Buffer.byteLength(content + separator, "utf8")
		const sectionStart = content.length + separator.length
		content += separator + parsed.content
		sections.push({
			start: sectionStart,
			end: content.length,
			asset_id: image.asset_id,
			...(isMirabaseAnswerSelfReference(parsed.content) ? { self_reference: true as const } : {}),
		})
		if (content.length > CONTENT_MAX_CHARS)
			throw new PermanentProcessingError("Native note OCR exceeds text budget")
		const ocr = parsed.meta?.["ocr_regions"]
		const rawLines =
			typeof ocr === "object" && ocr !== null && !Array.isArray(ocr)
				? (ocr as Record<string, unknown>)["lines"]
				: undefined
		if (Array.isArray(rawLines)) {
			for (const raw of rawLines) {
				if (typeof raw !== "object" || raw === null || Array.isArray(raw))
					continue
				const line = raw as Record<string, unknown>
				if (
					typeof line["start"] !== "number" ||
					typeof line["end"] !== "number"
				)
					continue
				lines.push({
					...line,
					start: line["start"] + offset,
					end: line["end"] + offset,
					asset_id: image.asset_id,
				})
			}
		}
		// Without spatial boxes, locate only to the whole real image; do not claim pixel positions for the text.
		if (!Array.isArray(rawLines) || rawLines.length === 0)
			lines.push({
				page: 1,
				start: offset,
				end: offset + Buffer.byteLength(parsed.content, "utf8"),
				box: { x: 0, y: 0, width: 1, height: 1 },
				rotation_degrees: 0,
				asset_id: image.asset_id,
			})
	}
	return {
		content,
		format: "text",
		meta: {
			modality: "image",
			native_note: nativeNoteMetadata(note),
			native_note_sections: sections,
			ocr_regions: { lines },
		},
		...(content.trim() ? {} : { noRecallableContent: "image_has_no_text" }),
	}
}
