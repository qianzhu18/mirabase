/**
 * Titles that are URLs: a saved link may declare its URL as the title, and an uploaded PDF may carry a file name that
 * is a URL mangled by the file system (`https:::arxiv.org:pdf:2602.01313.pdf`, with `/` turned into `:`). Such a title
 * does not tell the user which document it is, and the model may treat the URL as content.
 */
const URL_LIKE_TITLE = /^(?:https?:(?:\/\/|::)|www\.)/iu

export function isUrlLikeTitle(title: string): boolean {
  return URL_LIKE_TITLE.test(title.trim())
}

/**
 * Readable form of a URL title: the scheme is removed and mangled `:` are restored to `/`. Used only when no other
 * title exists: it at least names the site and page.
 */
export function readableUrlTitle(title: string): string {
  const trimmed = title.trim()
  const mangled = /^https?:::/iu.test(trimmed)
  const withoutScheme = trimmed.replace(/^https?:(?:\/\/|::)/iu, "")
  return (mangled ? withoutScheme.replaceAll(":", "/") : withoutScheme).replace(/(?<!\/)\/+$/u, "")
}
