import { EngineError } from "../engine-error.js"
import type { FilePreconditions } from "./file-write.js"

/**
 * Parses an `If-Match` value: `"<version id>"` or `*`. `if_match` in batch requests uses the same form; both the quoted
 * `file.etag` and a bare id are accepted. Only a single value: a list has no use.
 *
 * `W/"<version id>"` is accepted as the same version. A CDN that compresses a response weakens the strong ETag, clients
 * send it back in `If-Match`, and RFC strong comparison would fail every conditional write. Version ids are immutable,
 * and the weak mark only says the transfer encoding changed.
 */
export function parseEtag(raw: string, field: string): string {
  const trimmed = raw.trim()
  if (trimmed === "*") return trimmed
  const value = trimmed.startsWith("W/\"") ? trimmed.slice(2) : trimmed
  const unquoted = value.startsWith("\"") && value.endsWith("\"") && value.length >= 2 ? value.slice(1, -1) : value
  // Only an unquoted `*` means any version; `"*"` and `W/"*"` name a version called *, which does not exist.
  if (unquoted === "" || unquoted === "*" || /["\s,]/u.test(unquoted) || unquoted.startsWith("W/")) {
    throw new EngineError("validation_error", 422, "expected one strong ETag", field)
  }
  return unquoted
}

function preconditionFailed(currentVersionId: string | undefined, field: string): EngineError {
  // Create-only (`If-None-Match: *`) failing means a file is already there: rereading does not help, writing elsewhere
  // or dropping the header does. `remediationFor` gives it its own action by field.
  const message = field === "If-None-Match"
    ? "a file already exists at this path; If-None-Match: * only creates new files. Choose another path, or send If-Match with its version to replace it"
    : "the file is not at the version this request expected"
  return new EngineError("precondition_failed", 412, message, field, false, undefined, currentVersionId)
}

/** A moved baseline is a 412. An undefined `currentVersionId` means there is no file here. */
export function baselineMoved(currentVersionId: string | undefined): EngineError {
  return preconditionFailed(currentVersionId, "If-Match")
}

export function assertPreconditions(latest: string | undefined, preconditions: FilePreconditions): void {
  if (preconditions.ifNoneMatch === true && latest !== undefined) throw preconditionFailed(latest, "If-None-Match")
  const expected = preconditions.ifMatch
  if (expected === undefined) return
  if (latest === undefined || (expected !== "*" && expected !== latest)) throw baselineMoved(latest)
}

/** Commands by id only have `If-Match`: the entry already exists, so create-only makes no sense. */
export type EntryPreconditions = Pick<FilePreconditions, "ifMatch">

/**
 * An empty string differs from an absent header: an empty value is a malformed request, and treating it as absent would
 * silently turn compare-and-swap into last-write-wins.
 */
export function parsePreconditions(headers: {
  readonly ifMatch: string | undefined
  readonly ifNoneMatch: string | undefined
}): FilePreconditions {
  const { ifMatch, ifNoneMatch } = headers
  if (ifMatch !== undefined && ifNoneMatch !== undefined) {
    throw new EngineError("validation_error", 422, "send If-Match or If-None-Match, not both", "If-None-Match")
  }
  if (ifNoneMatch !== undefined && ifNoneMatch.trim() !== "*") {
    throw new EngineError("validation_error", 422, "If-None-Match only accepts *", "If-None-Match")
  }
  return {
    ...(ifMatch === undefined ? {} : { ifMatch: parseEtag(ifMatch, "If-Match") }),
    ...(ifNoneMatch === undefined ? {} : { ifNoneMatch: true as const }),
  }
}
