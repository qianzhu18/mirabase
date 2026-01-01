// A failure that no rerun can change: unsupported file type, undecodable encoding, unknown capture kind. Retrying such
// an error only occupies a worker slot and delays the result.
//
// The only test: would the same input give a different result on another run? Failures that can change (network, quota,
// a local inference service that is down) do not belong here: they heal by retrying, and marking them permanent loses
// content. When unsure, do not use this class: an extra retry is only slow, a missing retry loses content.
export class PermanentProcessingError extends Error {
  override readonly name = "PermanentProcessingError"
}
