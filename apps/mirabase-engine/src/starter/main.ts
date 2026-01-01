/**
 * Entry point of the starter deployment (`compose.quickstart.yml`): one engine container and one PostgreSQL.
 *
 *   node dist/starter/main.js       migrate, open the local tenant on the first start, then serve (`starter/starter-serve.ts`)
 *   node dist/starter/main.js env   print `export MIRABASE_API_URL=… MIRABASE_API_KEY=…` for `eval` in a shell
 *   node dist/starter/main.js demo  run the core loop against this engine (`starter/starter-demo.ts`)
 *
 * Production deployments do not use it: they run `dist/migrate.js` as its own step and the server with one or more
 * replicas.
 */

import { resolveStorageLayout } from "../bootstrap/runtime-boundary.js"
import { safeErrorText } from "../observability/redaction.js"
import { runStarterDemo } from "./starter-demo.js"
import { prepareStarter, starterApiUrl, starterBanner } from "./starter-serve.js"
import { readCredentials, starterStateDir } from "./starter-state.js"

async function credentialsOrExit() {
  const credentials = await readCredentials(starterStateDir(resolveStorageLayout(process.env).root))
  if (credentials === undefined) {
    console.error("no starter credentials yet: start the engine first (docker compose -f compose.quickstart.yml up -d)")
    process.exit(1)
  }
  return credentials
}

/** Single-quoted for a POSIX shell. */
function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}

const command = process.argv[2] ?? "serve"
try {
  if (command === "serve") {
    const prepared = await prepareStarter(process.env)
    console.log(starterBanner(prepared, process.env))
    await import("../developer-server.js")
  } else if (command === "env") {
    const credentials = await credentialsOrExit()
    console.log(`export MIRABASE_API_URL=${shellQuote(starterApiUrl(process.env))}`)
    console.log(`export MIRABASE_API_KEY=${shellQuote(credentials.api_key)}`)
    // On stderr: `eval "$(… env)"` reads stdout only, so a person sees this and the shell does not run it (a `#` line on
    // stdout is a command in an interactive zsh without INTERACTIVE_COMMENTS). A coding agent started from a shell that
    // has this variable would act with the root key.
    console.error("# MIRABASE_API_KEY is the root key of this deployment. Do not start coding agents from this shell;")
    console.error("# give each agent its own narrower key: docs/mcp.md, \"Give the agent its own key\".")
  } else if (command === "demo") {
    const credentials = await credentialsOrExit()
    await runStarterDemo({
      credentials,
      localUrl: `http://127.0.0.1:${process.env["MIRABASE_PORT"]?.trim() || "4010"}`,
      modelConfigured: (process.env["LLM_BASE_URL"]?.trim() ?? "") !== "",
      write: (line) => console.log(line),
    })
  } else {
    console.error(`unknown command ${JSON.stringify(command)}; expected serve, env or demo`)
    process.exitCode = 2
  }
} catch (error) {
  console.error(`mirabase starter ${command} failed:`, safeErrorText(error))
  process.exitCode = 1
}
