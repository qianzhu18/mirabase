import { EngineError } from "../engine-error.js"

/**
 * The key comes from the caller and is echoed into the message, so a URL with a very long key would otherwise give an
 * error as long as the URL. 64 code points keeps every real parameter name whole.
 */
export const ECHOED_QUERY_KEY_MAX_CHARS = 64

function echoedKey(key: string): string {
  // By code point, so a key cut inside a surrogate pair does not end in half a character.
  const chars = [...key]
  return chars.length <= ECHOED_QUERY_KEY_MAX_CHARS ? key : `${chars.slice(0, ECHOED_QUERY_KEY_MAX_CHARS).join("")}…`
}

/**
 * 422 for a query parameter the route does not take. The message lists the ones it does take, so a caller that guessed
 * a name (`depth` on the tree) finds the right one (`recursive`) from the error. Code, status and `field` are as before.
 */
export function unknownQueryParameter(key: string, allowed: Iterable<string>): EngineError {
  const names = [...allowed]
  const accepts = names.length === 0 ? "this route takes no query parameters" : `this route accepts: ${names.join(", ")}`
  return new EngineError("validation_error", 422, `unknown query parameter ${JSON.stringify(echoedKey(key))}; ${accepts}`, key)
}
