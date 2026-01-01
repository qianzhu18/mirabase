import { stat } from "node:fs/promises"
import { isAbsolute } from "node:path"
import { pathToFileURL } from "node:url"

import { hostedServiceVariablesOn } from "../../hosted-seam/service-env.js"
import { log } from "../../observability/logger.js"
import {
  providerRegistries,
  type AnswerModelProvider,
  type AsrProvider,
  type ClassifyProvider,
  type DistillProvider,
  type EmbeddingProvider,
  type OcrProvider,
  type RerankProvider,
  type WebSearchPortProvider,
} from "./ports.js"
import { ProviderRegistrationError, type ProviderFactory } from "./registry.js"

/**
 * Plugins: a self-hosted deployment lists ES modules in `MIRABASE_PROVIDER_PLUGINS` (absolute paths, comma-separated)
 * and the engine loads each once at startup. The default export of a module (or an export named `plugin`) is a
 * `MirabaseProviderPlugin`:
 *
 * ```js
 * export default {
 *   name: "acme-models",
 *   register(api) {
 *     api.rerank.register("acme", ({ env }) => createAcmeReranker(env.ACME_RERANK_URL))
 *   },
 * }
 * ```
 *
 * Then set `MIRABASE_RERANK=acme`. A plugin runs inside the engine process with the engine's privileges: it is not
 * confined to one tenant, it sees the text sent to it and any environment variable it reads. Load only code the
 * deployer wrote or reviewed.
 *
 * The hosted service loads no plugins, and that is enforced rather than promised: a process that is configured as the
 * multi-tenant hosted service (`hosted-seam/service-env.ts`) refuses to start when `MIRABASE_PROVIDER_PLUGINS` is set, before
 * any plugin file is read (`assertPluginsAllowed`).
 */
export type ProviderRegistrationApi = {
  readonly embedding: PortRegistration<EmbeddingProvider>
  readonly rerank: PortRegistration<RerankProvider>
  readonly answer: PortRegistration<AnswerModelProvider>
  readonly distill: PortRegistration<DistillProvider>
  readonly classify: PortRegistration<ClassifyProvider>
  readonly ocr: PortRegistration<OcrProvider>
  readonly asr: PortRegistration<AsrProvider>
  readonly webSearch: PortRegistration<WebSearchPortProvider>
}

export type PortRegistration<T> = { register(id: string, factory: ProviderFactory<T>): void }

export type MirabaseProviderPlugin = {
  /** Identifies the plugin in error messages; 1 to 64 characters. */
  readonly name: string
  register(api: ProviderRegistrationApi): void
}

export const PROVIDER_PLUGINS_ENV = "MIRABASE_PROVIDER_PLUGINS"

/**
 * The hard switch: provider plugins and the hosted service exclude each other. Throws before any file is touched, so a
 * hosted task definition that picked the variable up by mistake fails its deployment instead of running the module.
 */
export function assertPluginsAllowed(env: Readonly<Record<string, string | undefined>>): void {
  if ((env[PROVIDER_PLUGINS_ENV]?.trim() ?? "") === "") return
  const hosted = hostedServiceVariablesOn(env)
  if (hosted.length === 0) return
  throw new ProviderRegistrationError(
    `${PROVIDER_PLUGINS_ENV} cannot be combined with ${hosted.join(", ")}: provider plugins run with the engine's `
      + "privileges across every tenant, so the hosted multi-tenant service does not load them",
  )
}

/** Each file is loaded once: the engine may be created several times in one process (tests, command line). */
const loaded = new Map<string, Promise<string>>()

function apiFor(origin: string): ProviderRegistrationApi {
  const port = <T>(registry: { register(id: string, factory: ProviderFactory<T>, origin: string): void }): PortRegistration<T> => ({
    register: (id, factory) => registry.register(id, factory, origin),
  })
  return Object.freeze({
    embedding: port(providerRegistries.embedding),
    rerank: port(providerRegistries.rerank),
    answer: port(providerRegistries.answer),
    distill: port(providerRegistries.distill),
    classify: port(providerRegistries.classify),
    ocr: port(providerRegistries.ocr),
    asr: port(providerRegistries.asr),
    webSearch: port(providerRegistries.web_search),
  })
}

function isPlugin(value: unknown): value is MirabaseProviderPlugin {
  if (typeof value !== "object" || value === null) return false
  const candidate = value as { readonly name?: unknown; readonly register?: unknown }
  return typeof candidate.name === "string" && candidate.name.length >= 1 && candidate.name.length <= 64
    && typeof candidate.register === "function"
}

/**
 * Registers a plugin object that is already in memory (tests, or deployments embedding the engine in their own
 * process).
 */
export function registerProviderPlugin(plugin: MirabaseProviderPlugin): void {
  if (!isPlugin(plugin)) throw new ProviderRegistrationError("a provider plugin needs a name (1 to 64 characters) and a register(api) function")
  plugin.register(apiFor(plugin.name))
}

async function loadOne(path: string): Promise<string> {
  if (!isAbsolute(path)) throw new ProviderRegistrationError(`${PROVIDER_PLUGINS_ENV}: "${path}" must be an absolute path`)
  const info = await stat(path).catch(() => undefined)
  if (info === undefined || !info.isFile()) throw new ProviderRegistrationError(`${PROVIDER_PLUGINS_ENV}: "${path}" is not a file`)
  // Anyone who can write the file can run code in the engine. Bind mounts often report loose modes, so this is a
  // warning and not a refusal.
  if ((info.mode & 0o022) !== 0) log.warn("providers.plugin_writable_by_others", { path, mode: (info.mode & 0o777).toString(8) })
  const module = (await import(pathToFileURL(path).href)) as { readonly default?: unknown; readonly plugin?: unknown }
  const plugin = isPlugin(module.default) ? module.default : module.plugin
  if (!isPlugin(plugin)) {
    throw new ProviderRegistrationError(
      `${PROVIDER_PLUGINS_ENV}: "${path}" must export a plugin object { name, register(api) } as its default export or as "plugin"`,
    )
  }
  registerProviderPlugin(plugin)
  log.info("providers.plugin_loaded", { plugin: plugin.name, note: "runs with engine privileges across all tenants" })
  return plugin.name
}

/**
 * Loads the plugins listed in `MIRABASE_PROVIDER_PLUGINS` and returns their names. Does nothing when unset. A
 * non-absolute path, a missing file, an invalid export or a conflicting name fails startup: a configured plugin that
 * silently does not load is much harder to debug.
 */
export async function loadProviderPlugins(env: Readonly<Record<string, string | undefined>>): Promise<readonly string[]> {
  const raw = env[PROVIDER_PLUGINS_ENV]?.trim() ?? ""
  if (raw === "") return []
  assertPluginsAllowed(env)
  const paths = raw.split(",").map((path) => path.trim()).filter((path) => path !== "")
  const names: string[] = []
  for (const path of paths) {
    let pending = loaded.get(path)
    if (pending === undefined) {
      pending = loadOne(path)
      loaded.set(path, pending)
      // Failures are not cached: the next start (a retry in the same process) reports the same error instead of
      // pretending the plugin is loaded.
      pending.catch(() => loaded.delete(path))
    }
    names.push(await pending)
  }
  return names
}
