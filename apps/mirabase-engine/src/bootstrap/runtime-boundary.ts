import { join, resolve } from "node:path"

import { z } from "zod"

const MAX_SECRET_ENVELOPE_BYTES = 64 * 1024
/**
 * This list is also a release contract: `scripts/release/interface-core.mjs` extracts `secret_keys` from it into the
 * release-interface descriptor. Adding or removing a key changes the external interface, and whoever delivers secrets
 * must change with it.
 *
 * Retired provider keys (such as COHERE_API_KEY and TAVILY_API_KEY) are not listed: the envelope is a `strictObject`,
 * so delivering one fails the whole parse. This is intentional.
 */
const SECRET_KEYS = [
  "DASHSCOPE_API_KEY",
  "JINA_API_KEY",
  "TINYFISH_API_KEY",
  "LLM_API_KEY",
  "MIRABASE_EMBED_API_KEY",
  "MIRABASE_TRUSTED_MEMORY_WRITE_KEY",
  "MIRABASE_ACCOUNT_MEMORY_KEY_SECRET",
] as const

const processorSecretEnvelopeSchema = z.strictObject({
  version: z.literal(1),
  secrets: z.strictObject({
    DASHSCOPE_API_KEY: z.string().min(1).optional(),
    JINA_API_KEY: z.string().min(1).optional(),
    TINYFISH_API_KEY: z.string().min(1).optional(),
    LLM_API_KEY: z.string().min(1).optional(),
    MIRABASE_EMBED_API_KEY: z.string().min(1).optional(),
    MIRABASE_TRUSTED_MEMORY_WRITE_KEY: z.string().min(1).optional(),
    MIRABASE_ACCOUNT_MEMORY_KEY_SECRET: z.string().min(1).optional(),
  }),
})

export type RuntimeEnvironment = Readonly<Record<string, string | undefined>>
type ProcessorSecretKey = (typeof SECRET_KEYS)[number]
export type ProcessorSecrets = Readonly<Partial<Record<ProcessorSecretKey, string>>>

/**
 * Where the engine writes to disk. The relational database is not included: it is external and located by
 * `MIRABASE_DATABASE_URL`. Only the L0 layer of originals remains on the file system.
 */
export type StorageLayout = {
  readonly root: string
  readonly l0: string
}

export class ProcessorSecretEnvelopeError extends Error {
  override readonly name = "ProcessorSecretEnvelopeError"

  constructor(readonly reason: "invalid" | "oversized") {
    super(`Processor secret envelope is ${reason}.`)
  }
}

export class StorageRootError extends Error {
  override readonly name = "StorageRootError"

  constructor() {
    super("A vault-owned storage root is required for bundled processing.")
  }
}

export async function readProcessorSecrets(
  input: AsyncIterable<Uint8Array | string>,
  environment: RuntimeEnvironment,
): Promise<ProcessorSecrets> {
  if (environment["MIRABASE_SECRETS_STDIN"] !== "1") return {}

  const chunks: Buffer[] = []
  let byteCount = 0
  for await (const chunk of input) {
    const bytes = typeof chunk === "string" ? Buffer.from(chunk) : Buffer.from(chunk)
    byteCount += bytes.byteLength
    if (byteCount > MAX_SECRET_ENVELOPE_BYTES) {
      throw new ProcessorSecretEnvelopeError("oversized")
    }
    chunks.push(bytes)
  }

  let value: unknown
  try {
    value = JSON.parse(Buffer.concat(chunks).toString("utf8"))
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new ProcessorSecretEnvelopeError("invalid")
    }
    throw error
  }
  const parsed = processorSecretEnvelopeSchema.safeParse(value)
  if (!parsed.success) {
    throw new ProcessorSecretEnvelopeError("invalid")
  }
  const secrets: Partial<Record<ProcessorSecretKey, string>> = {}
  for (const key of SECRET_KEYS) {
    const secret = parsed.data.secrets[key]
    if (secret !== undefined) secrets[key] = secret
  }
  return secrets
}

export function mergeProcessorSecrets(
  publicEnvironment: RuntimeEnvironment,
  secrets: ProcessorSecrets,
): RuntimeEnvironment {
  if (publicEnvironment["MIRABASE_SECRETS_STDIN"] !== "1") return { ...publicEnvironment }

  const runtimeEnvironment = { ...publicEnvironment }
  for (const key of SECRET_KEYS) delete runtimeEnvironment[key]
  return { ...runtimeEnvironment, ...secrets }
}

export function resolveStorageLayout(
  environment: RuntimeEnvironment,
  developmentDefault?: string,
): StorageLayout {
  const configured = environment["MIRABASE_STORAGE_ROOT"]?.trim()
  if (
    (configured === undefined || configured === "")
    && environment["MIRABASE_SECRETS_STDIN"] === "1"
  ) {
    throw new StorageRootError()
  }
  const root = resolve(configured || developmentDefault || "")
  if (root === resolve("")) throw new StorageRootError()
  return {
    root,
    l0: join(root, "l0"),
  }
}
