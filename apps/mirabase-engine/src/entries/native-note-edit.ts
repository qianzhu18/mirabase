import type { Engine } from "../engine.js"
import { decodeNativeNote, NATIVE_NOTE_MEDIA_TYPE } from "./native-note.js"
import { captureOriginOf, readCaptureBytes } from "./capture-origin.js"
import { NATIVE_NOTE_MAX_BYTES } from "./native-note.js"
import type { CaptureInput } from "./entry-version.js"
import { EngineError } from "../engine-error.js"

/**
 * The legacy text editor sends only content: the ordered images of the base version are kept. The main write
 * transaction still decides the compare-and-swap.
 */
export async function preserveNativeNoteImages(
	engine: Engine,
	entryId: string,
	baseVersionId: string,
	input: CaptureInput,
	authorize: () => Promise<void>,
): Promise<CaptureInput> {
	if (input.kind !== "content") return input
	const row = (
		await engine.db.query<{
			l0_path: string | null
			object_ref: string | null
			meta: Record<string, unknown>
		}>(
			`SELECT c.l0_path,c.object_ref,c.meta FROM captures c JOIN versions v ON v.id=c.version_id
       JOIN entries e ON e.id=v.entry_id AND e.tenant=$3
      WHERE v.id=$1 AND e.id=$2`,
			[baseVersionId, entryId, engine.tenant],
		)
	).rows[0]
	if (row?.meta?.["mime"] !== NATIVE_NOTE_MEDIA_TYPE) return input
	await authorize()
	if (input.content.length > 200_000)
		throw new EngineError(
			"validation_error",
			422,
			"Native note text exceeds its budget",
			"content",
		)
	const note = decodeNativeNote(
		await readCaptureBytes(
			engine,
			engine.tenant,
			captureOriginOf(row),
			NATIVE_NOTE_MAX_BYTES,
		),
	)
	const bundle = JSON.stringify({
		format: note.format,
		draft_id: note.draft_id,
		text: input.content,
		images: note.images.map((image) => ({
			asset_id: image.asset_id,
			file_name: image.file_name,
			media_type: image.media_type,
			sha256: image.sha256,
			bytes_base64: Buffer.from(image.bytes).toString("base64"),
		})),
	})
	if (Buffer.byteLength(bundle) > NATIVE_NOTE_MAX_BYTES)
		throw new EngineError(
			"validation_error",
			422,
			"Native note exceeds its bundle budget",
			"content",
		)
	return { kind: "native-note", bundle }
}
