import { z } from "zod"

import { EngineError } from "../engine-error.js"
import { cloudInputString } from "./cloud-input-string.js"

const VISIBLE_ASCII_PATTERN = /^[!-~]{1,512}$/
const INVALID_IDEMPOTENCY_KEY_MESSAGE = "Idempotency-Key must be 1-512 visible ASCII characters"

/** Required normalized value shared by MCP governance inputs. */
export const RequiredIdempotencyKeySchema = cloudInputString(512, "trim", "nonempty")
  .pipe(z.string().regex(VISIBLE_ASCII_PATTERN))

/** Cloud REST idempotency key, normalized once at the request boundary. */
export function parseIdempotencyKey(value: unknown): string {
  const parsed = RequiredIdempotencyKeySchema.safeParse(value)
  if (parsed.success) return parsed.data
  throw new EngineError(
    "validation_error",
    422,
    INVALID_IDEMPOTENCY_KEY_MESSAGE,
    "Idempotency-Key",
  )
}
