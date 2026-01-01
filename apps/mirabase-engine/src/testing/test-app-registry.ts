import type { createDeveloperApp } from "../developer-app.js"

/** An app factory with the signature of the entry points (`developer-app.ts`). */
export type TestAppFactory = typeof createDeveloperApp

let registered: (() => Promise<TestAppFactory>) | undefined

/**
 * Registers the app factory of a build that serves more than the developer API (`test-app.ts`). The build's test setup
 * calls this once per worker. The factory is given as a loader, so the setup does not import the build's whole
 * application into every test file: the loader runs when a test file imports `test-app.ts`.
 */
export function registerTestApp(load: () => Promise<TestAppFactory>): void {
  if (registered !== undefined) throw new Error("another test app factory is already registered")
  registered = load
}

/** The registered loader, or `undefined` when the build registered none. */
export function registeredTestApp(): (() => Promise<TestAppFactory>) | undefined {
  return registered
}
