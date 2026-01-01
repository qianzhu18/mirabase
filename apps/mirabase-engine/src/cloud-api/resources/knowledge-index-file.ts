import { parsePath, type ParsedPath } from "../../paths/normalize.js"

/**
 * The knowledge map of a Space as a virtual file (`MIRABASE_KNOWLEDGE_MAP`), the `PROFILE.md` pattern: it exists only
 * with the switch on, otherwise it is an ordinary reserved path under `/.mirabase/`. Not a node: `tree` does not list it
 * and it has no versions. Writes keep answering 403 `reserved_path`. Keys with a metadata scope cannot read it: the
 * `files` route is not on `METADATA_SCOPE_ROUTES`.
 */
export const KNOWLEDGE_INDEX_FILE_PATH = "/.mirabase/knowledge/INDEX.md"

const KNOWLEDGE_INDEX_FILE_KEY = parsePath(KNOWLEDGE_INDEX_FILE_PATH).keys.join("/")

export function isKnowledgeIndexFile(path: ParsedPath): boolean {
  return path.keys.join("/") === KNOWLEDGE_INDEX_FILE_KEY
}
