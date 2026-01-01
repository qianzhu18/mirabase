export type EntrySpaceFilter = {
  readonly collectionIds: readonly string[]
  readonly includesDefault: boolean
}

export function entrySpacePredicate(
  entryAlias: string,
  collectionIdsParameter: string,
  includesDefaultParameter: string,
): string {
  return `(${entryAlias}.collection_id = ANY(${collectionIdsParameter}::text[])
    OR (${includesDefaultParameter}::boolean AND ${legacyDefaultReferencePredicate(`${entryAlias}.collection_id`, `${entryAlias}.tenant`)}))`
}
import { legacyDefaultReferencePredicate } from "../db/space-truth.js"
