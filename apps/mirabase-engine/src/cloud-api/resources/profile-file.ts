import { parsePath, type ParsedPath } from "../../paths/normalize.js"

/**
 * The profile of a Space as a virtual file. It exists only when `MIRABASE_MEMORY_PROFILE` is on; otherwise it is an
 * ordinary reserved path under `/.mirabase/`. Not a node: `tree` does not list it and it has no versions. Writes keep
 * answering 403 `reserved_path`, as for every path under `/.mirabase/`.
 */
export const PROFILE_FILE_PATH = "/.mirabase/memory/PROFILE.md"

const PROFILE_FILE_KEY = parsePath(PROFILE_FILE_PATH).keys.join("/")

export function isProfileFile(path: ParsedPath): boolean {
  return path.keys.join("/") === PROFILE_FILE_KEY
}
