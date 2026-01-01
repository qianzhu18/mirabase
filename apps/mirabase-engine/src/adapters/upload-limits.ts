// Parsers check their own limits (PDF 64 MB, images 16 MB) only after the whole upload is in memory, so the engine
// needs its own gate first: a single GB-sized video could exhaust memory.
//
// Both entry points share this gate (`POST /v1/blobs` and `POST /v1/files`). With separate copies, changing one limit
// would leave the other path open, and the symptom is an OOM kill that does not show which route let the file in.
export const MAX_UPLOAD_BYTES = 256 * 1024 * 1024

export function uploadTooLarge(file: File): boolean {
  return file.size > MAX_UPLOAD_BYTES
}
