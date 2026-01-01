/**
 * Redacts credentials in content before it is written (`redact_secrets` of `ingest`). Done only on request, because it
 * alters the caller's content.
 *
 * Only unambiguous shapes are matched, preferring a miss over a false positive: private key blocks, JWTs, tokens after
 * `Bearer`/`Basic`, well-known service key prefixes, and the value in forms such as `password=…` or `api_key: …`.
 * Emails, ordinary long strings and hashes are left alone; log redaction (`observability/redaction.ts`) is deliberately
 * broader.
 *
 * This is a safety net, not a guarantee: unknown key shapes pass through.
 */
const PRIVATE_KEY_END = /-----END [A-Z ]*PRIVATE KEY-----/gu

/**
 * The third element matches the end of each match of the rule. The rule runs only up to the last such end and the rest
 * is appended unchanged, which gives the same result. Without it the lazy `[\s\S]*?` of the private key rule is
 * quadratic on text with many `-----BEGIN … PRIVATE KEY-----` and no END.
 */
const CONTENT_SECRET_RULES: ReadonlyArray<readonly [RegExp, string, RegExp?]> = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/gu, "[redacted-private-key]", PRIVATE_KEY_END],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/gu, "[redacted-jwt]"],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{16,}/gu, "$1 [redacted]"],
  [/\b(?:sk|pk|rk)-(?:(?:live|test|proj|ant)-)?[A-Za-z0-9_-]{16,}/gu, "[redacted-key]"],
  [/\b(?:ghp|gho|ghu|ghs|ghr|github_pat|glpat)[_-][A-Za-z0-9_-]{20,}/gu, "[redacted-key]"],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/gu, "[redacted-key]"],
  [/\bAKIA[0-9A-Z]{16}\b/gu, "[redacted-key]"],
  [/\bAIza[0-9A-Za-z_-]{35}\b/gu, "[redacted-key]"],
  [/\b(?:mb_live|mb_test|whsec|cfut|jina|ntn)_[A-Za-z0-9_-]{12,}/gu, "[redacted-key]"],
  [
    /\b(api[_-]?key|apikey|access[_-]?token|auth[_-]?token|secret[_-]?key|client[_-]?secret|password|passwd)(["']?\s*[:=]\s*["']?)(?!\[redacted)[^\s"'&,;]{6,}/giu,
    "$1$2[redacted]",
  ],
]

function lastMatchEnd(text: string, closer: RegExp): number {
  let end = 0
  for (const match of text.matchAll(closer)) end = match.index + match[0].length
  return end
}

export type RedactedContent = { readonly text: string; readonly redacted: number }

/**
 * Returns the redacted text and the number of redactions. Text with nothing to redact is returned as is, with
 * `redacted` 0.
 */
export function redactContentSecrets(text: string): RedactedContent {
  let redacted = 0
  const out = CONTENT_SECRET_RULES.reduce((current, [pattern, replacement, closer]) => {
    const end = closer === undefined ? current.length : lastMatchEnd(current, closer)
    return current.slice(0, end).replace(pattern, (...args: unknown[]) => {
      redacted += 1
      // The callback receives (match, groups…, offset, input); `$1` and `$2` are substituted from the groups.
      return replacement.replace(/\$(\d)/gu, (_all, index: string) => String(args[Number(index)] ?? ""))
    }) + current.slice(end)
  }, text)
  return { text: out, redacted }
}
