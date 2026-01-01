import type { EvidenceLocator } from "./locator-types.js"

/**
 * Highlights and notes are different things, not two ways to fill one record: a highlight only shows attention, a note
 * is the user's own statement.
 */
export type AnnotationKind = "highlight" | "note"

/**
 * Resolution status of the anchor on the current source version.
 *
 * A version change never overwrites the original source: relocation is a new resolution result, and the annotation's
 * `version_id` and anchor stay traceable. No match, an ambiguous match or a damaged source all give `orphaned`; a
 * position is never guessed, because a wrong citation looks verifiable.
 */
export type AnnotationAnchorStatus = "resolved" | "orphaned"

/**
 * A mark the user left on one explicit version of an entry.
 *
 * A record already confirmed at the write boundary; this type does not verify source existence, same-tenant
 * authorization, author identity or anchor validity. `author_principal_id` must come from a server-verified principal;
 * a self-reported author or creation time is not an audit fact.
 */
export type Annotation = {
  readonly id: string
  readonly space_id: string
  readonly entry_id: string
  /** The explicit source version. "Current version" is not accepted because it drifts over time. */
  readonly version_id: string
  readonly kind: AnnotationKind
  /** The user's own words. Optional for a `highlight`, required for a `note`. */
  readonly body: string | null
  /** Anchors of a local annotation. Empty for a whole-entry note, which is still bound to the entry and version. */
  readonly locators: readonly EvidenceLocator[]
  /** The source text the anchor covers, used on read to check that the anchor still points at the same text. */
  readonly quote: string | null
  /**
   * Hash of the source version's text. When a position no longer matches, it tells a changed text from a wrong anchor.
   */
  readonly source_content_hash: string
  readonly anchor_status: AnnotationAnchorStatus
  readonly author_principal_id: string
  readonly created_at: string
  readonly updated_at: string
  /**
   * Starts at 1 and increases by one each time the user edits the text, so a reader can tell whether its copy is stale.
   */
  readonly revision: number
}
