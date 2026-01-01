import type { ProviderCallRecorder } from "../../observability/provider-calls.js"
import { pluginRecorder } from "./metered.js"

/**
 * Provider registry: one table per kind of external capability (embedding, rerank, answer, distillation,
 * classification, OCR, transcription, web search), selecting an implementation by its configured name.
 *
 * Built-in implementations do not use this table: their selection logic and defaults are in their own `create*FromEnv`
 * (`adapters/embedding.ts`, `adapters/rerank.ts`, …). The table only holds names other than the built-in ones, that is,
 * plugins a self-hosted deployment loads through `MIRABASE_PROVIDER_PLUGINS`. Built-in names are reserved, so a plugin
 * can never replace a configured built-in such as jina.
 *
 * The table is per process: engine, worker and command line in one process see the same one. Plugins are loaded once at
 * startup (`plugins.ts`) and do not change afterwards.
 */

/** Names of the ports, as used in configuration variables and documentation. */
export const PROVIDER_PORTS = ["embedding", "rerank", "answer", "distill", "classify", "ocr", "asr", "web_search"] as const
export type ProviderPort = (typeof PROVIDER_PORTS)[number]

/**
 * Name a plugin gives its implementation: starts with a lowercase letter, then letters, digits, `-` or `_`; at most 64
 * characters.
 */
export const PROVIDER_ID_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/u

/**
 * Built-in names per port, which plugins cannot use. `auto`, `none` and the retired `cohere` are included because they
 * already have a fixed meaning in the selection variables.
 */
export const BUILT_IN_PROVIDER_IDS: Readonly<Record<ProviderPort, readonly string[]>> = {
  embedding: ["auto", "dashscope", "local", "openai", "tei", "hash", "cohere", "unconfigured"],
  rerank: ["auto", "jina", "dashscope", "openai", "tei", "none", "cohere"],
  answer: ["endpoint", "none"],
  distill: ["endpoint", "none"],
  classify: ["endpoint", "none"],
  ocr: ["command", "none"],
  asr: ["command", "none"],
  web_search: ["tinyfish", "none"],
}

/**
 * What a factory receives: the deployment's environment variables (read-only) and the external call ledger. A plugin
 * reads its own configuration from `env`, preferably from variables named `MIRABASE_<PLUGIN>_*`. The factory is called
 * once when the engine is assembled and may throw: the error fails engine startup and is reported as is.
 */
export type ProviderContext = {
  readonly env: Readonly<Record<string, string | undefined>>
  /**
   * External call ledger. An implementation that sends external requests may record one line per call (with the real
   * usage from the provider response); otherwise the engine records an estimated line for it. The engine reserves quota
   * before each call (`metered.ts`); a plugin does not need and does not get `admit`.
   */
  readonly recorder?: ProviderCallRecorder
}

/**
 * Wraps a plugin instance in metering (`metered.ts`): each call first passes the free plan's monthly model quota and is
 * then recorded. OCR and transcription are wrapped where they are called (`adapters/parsers.ts`) instead, because
 * transcription must measure the duration first and shares recognition slots with the built-in commands.
 */
export type ProviderMeter<T> = (instance: T, recorder: ProviderCallRecorder, id: string) => T

export type ProviderFactory<T> = (context: ProviderContext) => T

type Registration<T> = { readonly factory: ProviderFactory<T>; readonly origin: string }

export class ProviderRegistrationError extends Error {
  override readonly name = "ProviderRegistrationError"
}

export class ProviderRegistry<T> {
  readonly #entries = new Map<string, Registration<T>>()

  constructor(readonly port: ProviderPort, private readonly meter?: ProviderMeter<T>) {}

  /** `origin` is the name of the registering plugin, used to identify it in errors. */
  register(id: string, factory: ProviderFactory<T>, origin: string): void {
    if (!PROVIDER_ID_PATTERN.test(id)) {
      throw new ProviderRegistrationError(
        `${origin}: ${this.port} provider id "${id}" is invalid; use 1 to 64 of a-z, 0-9, '-', '_', starting with a letter`,
      )
    }
    if (BUILT_IN_PROVIDER_IDS[this.port].includes(id)) {
      throw new ProviderRegistrationError(`${origin}: ${this.port} provider id "${id}" is built in and cannot be replaced`)
    }
    const existing = this.#entries.get(id)
    if (existing !== undefined) {
      throw new ProviderRegistrationError(
        `${origin}: ${this.port} provider id "${id}" is already registered by ${existing.origin}`,
      )
    }
    if (typeof factory !== "function") {
      throw new ProviderRegistrationError(`${origin}: ${this.port} provider "${id}" needs a factory function`)
    }
    this.#entries.set(id, { factory, origin })
  }

  has(id: string): boolean {
    return this.#entries.has(id)
  }

  /**
   * Creates an instance by name. Returns undefined for an unknown name, leaving the caller to fail or use its own
   * fallback. With a ledger the instance is wrapped in metering: plugin calls reserve the free plan's model quota and
   * are recorded like built-in adapters.
   */
  create(id: string, context: ProviderContext): T | undefined {
    const entry = this.#entries.get(id)
    if (entry === undefined) return undefined
    const recorder = context.recorder
    if (recorder === undefined) return entry.factory(context)
    const instance = entry.factory({ ...context, recorder: pluginRecorder(recorder) })
    return this.meter === undefined ? instance : this.meter(instance, recorder, id)
  }

  ids(): readonly string[] {
    return [...this.#entries.keys()].sort()
  }

  /** For tests only: removes all registered plugins. */
  clear(): void {
    this.#entries.clear()
  }
}

/**
 * Builds the error for a name found neither among the built-ins of the selection variable nor in the plugin table,
 * listing the choices of both.
 */
export function unknownProviderMessage(variable: string, value: string, port: ProviderPort, registry: { ids(): readonly string[] }): string {
  const builtIns = BUILT_IN_PROVIDER_IDS[port].filter((id) => id !== "cohere" && id !== "unconfigured")
  const plugins = registry.ids()
  return `${variable}=${value} is not a known ${port} provider; built in: ${builtIns.join(", ")}`
    + (plugins.length === 0 ? " (no plugin providers are loaded; see MIRABASE_PROVIDER_PLUGINS)" : `; from plugins: ${plugins.join(", ")}`)
}
