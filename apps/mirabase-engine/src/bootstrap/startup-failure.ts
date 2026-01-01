/**
 * How a server entry point reports a failed start: one line that names the cause, first, then the stack frames for
 * whoever needs them. Without this Node prints the throwing source line and the stack before the message, and an
 * operator reading `docker compose logs` sees code where the setting to fix should be.
 *
 * Startup errors are the engine's own configuration messages, and their hint after the first colon is the point (the
 * log rule of `observability/redaction.ts` keeps only the part before it, which is right for user input, not here). A
 * connection string or a key could still be quoted in one, so URL credentials and key-shaped strings are masked.
 */
const URL_CREDENTIALS = /\b([a-z][a-z0-9+.-]*:\/\/[^\s/:@]+):[^\s/@]+@/giu
const KEY_SHAPES = /\b(?:mb_live|sk|whsec|jina)[-_][A-Za-z0-9_-]{12,}/gu

export function startupFailureText(error: unknown): string {
  const text = error instanceof Error ? `${error.name === "Error" ? "" : `${error.name}: `}${error.message}` : String(error)
  return text.replace(URL_CREDENTIALS, "$1:[redacted]@").replace(KEY_SHAPES, "[redacted-key]")
}

export function reportStartupFailure(error: unknown, write: (text: string) => void = (text) => process.stderr.write(text)): void {
  write(`mirabase engine did not start: ${startupFailureText(error)}\n`)
  if (error instanceof Error && error.stack !== undefined) {
    const frames = error.stack.split("\n").filter((line) => line.trimStart().startsWith("at "))
    if (frames.length > 0) write(`${frames.join("\n")}\n`)
  }
  process.exitCode = 1
}
