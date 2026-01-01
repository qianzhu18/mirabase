import { reportStartupFailure } from "./bootstrap/startup-failure.js"
import { createDeveloperApp } from "./developer-app.js"
import { startEngineServer } from "./server-runtime.js"

// The developer API only (`/v2` and operations routes). Requires MIRABASE_DEVELOPER_API=on. This is the entry of the
// open build, whose secrets the operator writes by hand: a weak one stops the start (`bootstrap/secret-strength.ts`).
await startEngineServer(createDeveloperApp, { weakSecrets: "refuse" }).catch((error: unknown) => {
  reportStartupFailure(error)
  // Pools or timers opened before the failure would keep the process alive.
  process.exit(1)
})
