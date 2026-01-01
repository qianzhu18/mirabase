import type { Hono } from "hono"

import { createAppShell, type AppContext, type EnvMap, type ReadinessProbe } from "./app-shell.js"
import type { CloudApiOptions } from "./cloud-api/options.js"
import type { Engine } from "./engine.js"

export type { ReadinessProbe } from "./app-shell.js"

/**
 * The developer API only: operations routes and `/v2`. It imports none of the routes outside the developer API (`/v1`,
 * `/internal`), so it compiles without their modules. Starting it with `MIRABASE_DEVELOPER_API` off is a configuration
 * error.
 */
export function createDeveloperApp(
  engine: Engine,
  env: EnvMap = process.env,
  cloudOptions?: CloudApiOptions,
  readinessProbe?: ReadinessProbe,
): Hono<AppContext> {
  return createAppShell(engine, env, cloudOptions, readinessProbe, undefined)
}
