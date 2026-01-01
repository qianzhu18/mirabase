import type { AuthServices } from "../access/auth/index.js"
import type { ObjectStore } from "../object-store/index.js"

/**
 * What the cloud runtime (`runtime-config.ts`) hands to the HTTP composition: shared by the `/v1` cloud face
 * (`index.ts`, `registerCloudApi`) and the developer API (`/v2`). Kept apart from `index.ts` so that composing only
 * the developer API does not import the `/v1` route registrations.
 */
export type CloudApiOptions = {
  readonly cloudAuth: AuthServices
  /**
   * Object store for direct uploads. Required, not optional: a default that runs but does not upload would hide a
   * missing bucket until a user finishes uploading. When unconfigured, pass `createUnavailableObjectStore()`; the
   * upload routes then return 503 naming what is missing.
   */
  readonly objectStore: ObjectStore
  /**
   * Test doubles for the GitHub, email, Turnstile and payment ports of the console. Only tests pass them, and they
   * matter only under `cloud_developer` in hosted builds.
   */
  readonly consolePorts?: HostedConsolePorts
}

/**
 * The hosted console's outside services, as stand-ins a test injects. The open build has no console and accepts and
 * ignores them; the hosted build declares their types by merging its `ConsolePorts` into this interface.
 */
export interface HostedConsolePorts {
  readonly [port: string]: unknown
}
