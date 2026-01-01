import { createHash } from "node:crypto"
import { spawn } from "node:child_process"
import { z } from "zod"
import { EngineError } from "../engine-error.js"

/** One version original owns the text and all images; there are no separate or hidden image entries. */
export const NATIVE_NOTE_MEDIA_TYPE = "application/vnd.mirabase.note+json"
export const NATIVE_NOTE_FORMAT = "mirabase.note/1"
export const NATIVE_NOTE_MAX_BYTES = 29 * 1024 * 1024
export const NATIVE_NOTE_MAX_IMAGE_BYTES = 10 * 1024 * 1024
export const NATIVE_NOTE_MAX_TOTAL_IMAGE_BYTES = 20 * 1024 * 1024
export const NATIVE_NOTE_MAX_IMAGE_PIXELS = 16_000_000
const MAX_TOTAL_PIXELS = 64_000_000
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u
const ImageWire = z
	.object({
		asset_id: z.string().regex(ID),
		file_name: z
			.string()
			.min(1)
			.max(255)
			.refine((s) => !/[\\/\u0000-\u001f\u007f]/u.test(s)),
		media_type: z.enum(["image/png", "image/jpeg", "image/webp", "image/gif"]),
		sha256: z.string().regex(/^[0-9a-f]{64}$/u),
		bytes_base64: z
			.string()
			.max(Math.ceil(NATIVE_NOTE_MAX_IMAGE_BYTES / 3) * 4)
			.regex(/^[A-Za-z0-9+/]*={0,2}$/u),
	})
	.strict()
const Wire = z
	.object({
		format: z.literal(NATIVE_NOTE_FORMAT),
		draft_id: z.string().regex(ID),
		text: z.string().max(200_000),
		images: z.array(ImageWire).min(1).max(20),
	})
	.strict()

export const NativeNoteImageMetadataSchema = z
	.object({
		asset_id: z.string().regex(ID),
		file_name: z.string().min(1).max(255),
		media_type: z.enum(["image/png", "image/jpeg", "image/webp", "image/gif"]),
		sha256: z.string().regex(/^[0-9a-f]{64}$/u),
		content_length: z
			.number()
			.int()
			.positive()
			.max(NATIVE_NOTE_MAX_IMAGE_BYTES),
		width: z.number().int().positive(),
		height: z.number().int().positive(),
	})
	.strict()
export const NativeNoteMetadataSchema = z
	.object({
		format: z.literal(NATIVE_NOTE_FORMAT),
		draft_id: z.string().regex(ID),
		text: z.string().max(200_000),
		images: z.array(NativeNoteImageMetadataSchema).min(1).max(20),
	})
	.strict()
export type NativeNoteImageMetadata = z.infer<
	typeof NativeNoteImageMetadataSchema
>
export type NativeNoteMetadata = z.infer<typeof NativeNoteMetadataSchema>
export type NativeNoteImage = NativeNoteImageMetadata & {
	readonly bytes: Uint8Array
}
export type NativeNote = Omit<NativeNoteMetadata, "images"> & {
	readonly images: readonly NativeNoteImage[]
}

function invalid(message: string): never {
	throw new EngineError(
		"validation_error",
		422,
		`Invalid native note: ${message}`,
		"native_note",
	)
}

/**
 * Reads the trusted format header and limits pixels before a decoder starts, so a decompression bomb cannot allocate a
 * large image before the check.
 */
function imageHeader(bytes: Buffer): {
	media_type: NativeNoteImageMetadata["media_type"]
	width: number
	height: number
} {
	if (
		bytes.length >= 33 &&
		bytes
			.subarray(0, 8)
			.equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) &&
		bytes.toString("ascii", 12, 16) === "IHDR" &&
		bytes.readUInt32BE(8) === 13
	) {
		return {
			media_type: "image/png",
			width: bytes.readUInt32BE(16),
			height: bytes.readUInt32BE(20),
		}
	}
	if (
		bytes.length >= 13 &&
		["GIF87a", "GIF89a"].includes(bytes.toString("ascii", 0, 6))
	) {
		return {
			media_type: "image/gif",
			width: bytes.readUInt16LE(6),
			height: bytes.readUInt16LE(8),
		}
	}
	if (
		bytes.length >= 30 &&
		bytes.toString("ascii", 0, 4) === "RIFF" &&
		bytes.toString("ascii", 8, 12) === "WEBP" &&
		bytes.readUInt32LE(4) + 8 === bytes.length
	) {
		const kind = bytes.toString("ascii", 12, 16)
		if (kind === "VP8X")
			return {
				media_type: "image/webp",
				width: bytes.readUIntLE(24, 3) + 1,
				height: bytes.readUIntLE(27, 3) + 1,
			}
		if (
			kind === "VP8 " &&
			bytes.subarray(23, 26).equals(Buffer.from([0x9d, 0x01, 0x2a]))
		) {
			return {
				media_type: "image/webp",
				width: bytes.readUInt16LE(26) & 0x3fff,
				height: bytes.readUInt16LE(28) & 0x3fff,
			}
		}
		if (kind === "VP8L" && bytes[20] === 0x2f) {
			const b0 = bytes[21]!,
				b1 = bytes[22]!,
				b2 = bytes[23]!,
				b3 = bytes[24]!
			return {
				media_type: "image/webp",
				width: 1 + b0 + ((b1 & 0x3f) << 8),
				height: 1 + (b1 >> 6) + (b2 << 2) + ((b3 & 0x0f) << 10),
			}
		}
	}
	if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
		let offset = 2
		while (offset + 3 < bytes.length) {
			if (bytes[offset++] !== 0xff) invalid("invalid JPEG marker")
			while (bytes[offset] === 0xff) offset++
			const marker = bytes[offset++]
			if (marker === undefined || marker === 0xd9 || marker === 0xda) break
			if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue
			const length = bytes.readUInt16BE(offset)
			if (length < 2 || offset + length > bytes.length)
				invalid("truncated JPEG")
			if (
				[
					0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd,
					0xce, 0xcf,
				].includes(marker)
			) {
				if (length < 8) invalid("invalid JPEG dimensions")
				return {
					media_type: "image/jpeg",
					width: bytes.readUInt16BE(offset + 5),
					height: bytes.readUInt16BE(offset + 3),
				}
			}
			offset += length
		}
	}
	return invalid("unsupported or malformed image bytes")
}

export function decodeNativeNote(bytes: Uint8Array): NativeNote {
	if (bytes.byteLength > NATIVE_NOTE_MAX_BYTES) invalid("bundle exceeds 29 MiB")
	let raw: unknown
	try {
		raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))
	} catch {
		return invalid("not UTF-8 JSON")
	}
	const parsed = Wire.safeParse(raw)
	if (!parsed.success) invalid("invalid manifest")
	const ids = new Set<string>()
	let totalBytes = 0,
		totalPixels = 0
	const images = parsed.data.images.map((image): NativeNoteImage => {
		if (ids.has(image.asset_id)) invalid("duplicate asset_id")
		ids.add(image.asset_id)
		const body = Buffer.from(image.bytes_base64, "base64")
		if (
			body.length === 0 ||
			body.length > NATIVE_NOTE_MAX_IMAGE_BYTES ||
			body.toString("base64") !== image.bytes_base64
		)
			invalid("invalid image encoding or size")
		totalBytes += body.length
		if (totalBytes > NATIVE_NOTE_MAX_TOTAL_IMAGE_BYTES)
			invalid("images exceed 20 MiB")
		const sha256 = createHash("sha256").update(body).digest("hex")
		if (sha256 !== image.sha256) invalid("image checksum mismatch")
		const header = imageHeader(body)
		if (header.media_type !== image.media_type)
			invalid("image MIME does not match bytes")
		const pixels = header.width * header.height
		if (
			header.width < 1 ||
			header.height < 1 ||
			pixels > NATIVE_NOTE_MAX_IMAGE_PIXELS
		)
			invalid("image exceeds pixel budget")
		totalPixels += pixels
		if (totalPixels > MAX_TOTAL_PIXELS)
			invalid("images exceed total pixel budget")
		return {
			asset_id: image.asset_id,
			file_name: image.file_name,
			media_type: header.media_type,
			sha256,
			content_length: body.length,
			width: header.width,
			height: header.height,
			bytes: body,
		}
	})
	return {
		format: NATIVE_NOTE_FORMAT,
		draft_id: parsed.data.draft_id,
		text: parsed.data.text,
		images,
	}
}

export function nativeNoteMetadata(note: NativeNote): NativeNoteMetadata {
	return {
		...note,
		images: note.images.map(({ bytes: _bytes, ...image }) => image),
	}
}

/**
 * Decodes the first frame before an upload completes, with network protocols disabled and limits on allocation, pixels,
 * threads and duration. A missing decoder is a 503; an image is never assumed valid.
 */
export async function validateNativeNoteImages(
	note: NativeNote,
): Promise<void> {
	for (const image of note.images) {
		await new Promise<void>((resolve, reject) => {
			let settled = false
			const child = spawn(
				"ffmpeg",
				[
					"-hide_banner",
					"-v",
					"error",
					"-nostdin",
					"-xerror",
					"-max_alloc",
					"100663296",
					"-max_pixels",
					String(NATIVE_NOTE_MAX_IMAGE_PIXELS),
					"-threads",
					"1",
					"-protocol_whitelist",
					"pipe",
					"-err_detect",
					"explode",
					"-i",
					"pipe:0",
					"-frames:v",
					"1",
					"-f",
					"null",
					"-",
				],
				{ stdio: ["pipe", "ignore", "pipe"] },
			)
			const finish = (error?: Error) => {
				if (settled) return
				settled = true
				clearTimeout(timer)
				if (error) reject(error)
				else resolve()
			}
			const timer = setTimeout(() => {
				child.kill("SIGKILL")
				finish(
					new EngineError(
						"validation_error",
						422,
						"Image decoding exceeded its budget",
						"native_note",
					),
				)
			}, 10_000)
			child.on("error", () =>
				finish(
					new EngineError(
						"unavailable",
						503,
						"Native note image validation is unavailable",
					),
				),
			)
			child.on("close", (code) =>
				finish(
					code === 0
						? undefined
						: new EngineError(
								"validation_error",
								422,
								"Invalid native note image encoding",
								"native_note",
							),
				),
			)
			child.stderr.resume()
			child.stdin.on("error", () => {})
			child.stdin.end(image.bytes)
		})
	}
}
