import { createHash } from "node:crypto"
import { deflateSync } from "node:zlib"
import { NATIVE_NOTE_FORMAT } from "./native-note.js"

function crc32(bytes: Uint8Array): number {
	let crc = 0xffffffff
	for (const byte of bytes) {
		crc ^= byte
		for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
	}
	return (crc ^ 0xffffffff) >>> 0
}
function chunk(kind: string, body: Uint8Array): Buffer {
	const typed = Buffer.concat([Buffer.from(kind), body])
	const length = Buffer.alloc(4)
	length.writeUInt32BE(body.length)
	const crc = Buffer.alloc(4)
	crc.writeUInt32BE(crc32(typed))
	return Buffer.concat([length, typed, crc])
}
const ihdr = Buffer.alloc(13)
ihdr.writeUInt32BE(1, 0)
ihdr.writeUInt32BE(1, 4)
ihdr[8] = 8
ihdr[9] = 6
export const NOTE_TEST_PNG = Buffer.concat([
	Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
	chunk("IHDR", ihdr),
	chunk("IDAT", deflateSync(Buffer.from([0, 1, 2, 3, 255]))),
	chunk("IEND", Buffer.alloc(0)),
])
export function noteImage(
	assetId = "image-1",
	bytes: Uint8Array = NOTE_TEST_PNG,
) {
	return {
		asset_id: assetId,
		file_name: `${assetId}.png`,
		media_type: "image/png",
		sha256: createHash("sha256").update(bytes).digest("hex"),
		bytes_base64: Buffer.from(bytes).toString("base64"),
	}
}
export function noteBundle(
	text = "图片旁边的备注",
	images = [noteImage()],
): Buffer {
	return Buffer.from(
		JSON.stringify({
			format: NATIVE_NOTE_FORMAT,
			draft_id: "draft-1",
			text,
			images,
		}),
		"utf8",
	)
}
