import type { EnvMap } from "../app-shell.js"
import { createDeveloperApp } from "../developer-app.js"

import { registeredTestApp, type TestAppFactory } from "./test-app-registry.js"

/**
 * The developer API. A fixture that passes no application environment gets it switched on with a test operator key,
 * because this build has nothing else to serve; an environment that sets the switch itself is used as given.
 */
const createDefaultTestApp: TestAppFactory = (engine, env, cloudOptions, readinessProbe) =>
  createDeveloperApp(engine, withDeveloperApi(env ?? process.env), cloudOptions, readinessProbe)

function withDeveloperApi(env: EnvMap): EnvMap {
  if (env["MIRABASE_DEVELOPER_API"] !== undefined) return env
  return { ...env, MIRABASE_DEVELOPER_API: "on", MIRABASE_API_KEY: env["MIRABASE_API_KEY"] ?? "test-operator-key" }
}

/**
 * The app factory that shared test fixtures (`cloud-api/test-fixture.ts`) build their apps with: the one the build's
 * test setup registered (`test-app-registry.ts`), or the developer API when it registered none. A registered factory
 * is loaded here, while this module is evaluated, so a build's application is in place before any fixture is built.
 */
export const createTestApp: TestAppFactory = await (registeredTestApp() ?? (() => Promise.resolve(createDefaultTestApp)))()
