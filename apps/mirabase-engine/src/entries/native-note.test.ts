import { expect, test } from "vitest"
import {
	decodeNativeNote,
	nativeNoteMetadata,
	validateNativeNoteImages,
	NATIVE_NOTE_MAX_BYTES,
} from "./native-note.js"
import {
	noteBundle,
	noteImage,
	NOTE_TEST_PNG,
} from "./native-note-test-support.js"
import { skipWithoutMediaTools } from "../testing/optional-test-tools.js"

test("one original preserves exact text, ordered image identities, bytes and trusted dimensions", async (ctx) => {
	skipWithoutMediaTools(ctx)
	const note = decodeNativeNote(
		noteBundle("  备注\n不改格式 ", [noteImage("second"), noteImage("first")]),
	)
	expect(note.text).toBe("  备注\n不改格式 ")
	expect(note.images.map((x) => x.asset_id)).toEqual(["second", "first"])
	expect(note.images[0]?.bytes).toEqual(NOTE_TEST_PNG)
	expect(nativeNoteMetadata(note).images[0]).toMatchObject({
		width: 1,
		height: 1,
		media_type: "image/png",
	})
	expect(JSON.stringify(nativeNoteMetadata(note))).not.toContain("bytes_base64")
	await expect(validateNativeNoteImages(note)).resolves.toBeUndefined()
})
test.each([
	["duplicate asset identity", [noteImage(), noteImage()]],
	["not an image", [noteImage("bad", Buffer.from("not an image"))]],
	["wrong MIME", [{ ...noteImage(), media_type: "image/jpeg" }]],
	["wrong SHA", [{ ...noteImage(), sha256: "0".repeat(64) }]],
	[
		"invalid base64",
		[{ ...noteImage(), bytes_base64: noteImage().bytes_base64 + "!" }],
	],
	["path filename", [{ ...noteImage(), file_name: "../x.png" }]],
	["empty images", []],
	[
		"too many images",
		Array.from({ length: 21 }, (_, i) => noteImage(`image-${i}`)),
	],
])("rejects %s before a write", (_name, images) => {
	expect(() => decodeNativeNote(noteBundle("", images))).toThrow()
})
test("image pixel budget is checked from bytes before a decoder can allocate", () => {
	const huge = Buffer.from(NOTE_TEST_PNG)
	huge.writeUInt32BE(17_000_000, 16)
	expect(() =>
		decodeNativeNote(noteBundle("", [noteImage("huge", huge)])),
	).toThrow(/pixel budget/)
})
test("bundle byte budget is checked before JSON decoding", () => {
	expect(() =>
		decodeNativeNote(Buffer.alloc(NATIVE_NOTE_MAX_BYTES + 1)),
	).toThrow(/29 MiB/)
})
test("a maximum-size image cannot overflow the base64 validator stack", () => {
	const bytes = Buffer.alloc(10 * 1024 * 1024)
	NOTE_TEST_PNG.copy(bytes)
	expect(
		decodeNativeNote(noteBundle("", [noteImage("large", bytes)])).images[0]
			?.content_length,
	).toBe(bytes.length)
})
test("a plausible header with corrupt payload is rejected by the bounded real decoder", async (ctx) => {
	skipWithoutMediaTools(ctx)
	const corrupt = Buffer.from(NOTE_TEST_PNG)
	corrupt.fill(0, 45, 55)
	const note = decodeNativeNote(noteBundle("", [noteImage("corrupt", corrupt)]))
	await expect(validateNativeNoteImages(note)).rejects.toMatchObject({
		status: 422,
	})
})
