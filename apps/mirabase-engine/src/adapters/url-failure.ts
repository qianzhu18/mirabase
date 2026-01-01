/**
 * Builds and reads the failure reason for a web page that could not be parsed, in one place: `parsers.ts` builds it and
 * the `/v2` response layer reads it (`cloud-api/resources/developer-failure.ts`). Do not change the prefix: every
 * client recognizes it. The reasons after it are text for people; the reader only uses the two phrases below to tell
 * "not fetched" from "fetched but no article text", so wording changes belong here only. Rows written by older
 * versions hold the Chinese phrases (`LEGACY_*`), and clients may still match them, so the reader accepts both.
 */
export const URL_FAILURE_PREFIX = "url parsing failed"

/** The engine's own fetch failed: site unreachable, timeout, anti-bot, or not a public address. */
export const URL_FETCH_FAILED_REASON = "engine fetch failed"

/** The page was fetched but no article text could be extracted: empty page, too short, or failed the quality gate. */
export const URL_NO_ARTICLE_REASON = "no article text extracted"

/** The Chinese phrases of the two reasons, written by older versions; stored rows keep them. */
const LEGACY_URL_FETCH_FAILED_REASON = "引擎自抓失败"
const LEGACY_URL_NO_ARTICLE_REASON = "未抽出正文"

export function urlFailureMessage(host: string, reasons: readonly string[]): string {
  return `${URL_FAILURE_PREFIX} for ${host}: ${reasons.join("; ")}`
}

export type UrlFailure = {
  readonly host: string
  /**
   * `fetch`: the last step failed to fetch. `content`: fetched but no article text. `other`: anything else (such as an
   * engine without fetching configured).
   */
  readonly kind: "fetch" | "content" | "other"
}

const URL_FAILURE = new RegExp(`^${URL_FAILURE_PREFIX} for (\\S+): (.*)$`, "su")

export function readUrlFailure(message: string): UrlFailure | undefined {
  const match = URL_FAILURE.exec(message.trim())
  if (match === null) return undefined
  const [, host = "", reasons = ""] = match
  // Check fetch first: after the clipped DOM yields no article the engine fetches once itself, and a failed fetch is
  // then the cause of this failure.
  if (reasons.includes(URL_FETCH_FAILED_REASON) || reasons.includes(LEGACY_URL_FETCH_FAILED_REASON)) {
    return { host, kind: "fetch" }
  }
  if (reasons.includes(URL_NO_ARTICLE_REASON) || reasons.includes(LEGACY_URL_NO_ARTICLE_REASON)) {
    return { host, kind: "content" }
  }
  return { host, kind: "other" }
}
