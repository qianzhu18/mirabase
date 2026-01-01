/**
 * Checks the models this engine is configured with (`ops/models-check.ts`), from inside its environment:
 *
 *   node dist/ops/models-check-cli.js           # a table, one line per model slot
 *   node dist/ops/models-check-cli.js --json    # the same rows as one JSON line
 *
 * Exit code 1 when a configured model fails its call; a slot that is off is not a failure.
 */

import { safeErrorText } from "../observability/redaction.js"
import { checkModels, formatModelRows } from "./models-check.js"

try {
  const rows = await checkModels(process.env)
  console.log(process.argv.includes("--json") ? JSON.stringify(rows) : formatModelRows(rows))
  if (rows.some((row) => row.status === "failed")) process.exitCode = 1
} catch (error) {
  console.error("models check failed:", safeErrorText(error))
  process.exitCode = 1
}
