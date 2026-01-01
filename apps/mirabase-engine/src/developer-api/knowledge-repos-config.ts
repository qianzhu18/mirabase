import { readFileSync } from "node:fs"

import { z } from "zod"

import { resolveTrustedProxy, type TrustedProxy } from "./trusted-proxy.js"

type Env = Readonly<Record<string, string | undefined>>

/**
 * Public knowledge repositories, phase 0: a few curated repositories, each an ordinary Space in the curating account,
 * exposed at a read-only MCP address `/mcp/@{owner}/{slug}`. The server holds a read-only key bound to that Space on
 * the caller's behalf; callers need no account and no key.
 *
 * Deployment switch, off by default. It depends on the developer API: nothing is read while `MIRABASE_DEVELOPER_API` is
 * off. When off, the route surface is unchanged (the route is not in the specification; see
 *). Only repositories in the manifest file are served; every other path is 404.
 */
export const KNOWLEDGE_REPOS_ENV = "MIRABASE_KNOWLEDGE_REPOS"
export const KNOWLEDGE_REPOS_FILE_ENV = "MIRABASE_KNOWLEDGE_REPOS_FILE"
export const KNOWLEDGE_REPOS_SECRET_ENV = "MIRABASE_KNOWLEDGE_REPOS_SECRET"

/**
 * The manifest names the environment variable that holds the key, and only this prefix is allowed: credentials stay out
 * of the manifest file and cannot collide with other configuration.
 */
const KEY_ENV_PATTERN = /^MIRABASE_KNOWLEDGE_REPO_KEY_[A-Z0-9_]{1,64}$/u

/** Limits. All are per process, so N replicas allow N times as much (as in `developer-limits.ts`). */
export type KnowledgeRepoLimits = {
  /** Requests per minute from one source IP (handshake, tool listing and tool calls all count). */
  readonly ipRequestsPerMinute: number
  /** Tool calls per day (UTC) from one source IP, across all repositories. */
  readonly ipCallsPerDay: number
  /** Tool calls per minute for one repository, across all sources. */
  readonly repoCallsPerMinute: number
  /**
   * Maximum answers generated per day (UTC) for anonymous callers across all repositories. 0 disables the answer tool.
   */
  readonly answersPerDay: number
}

const LIMIT_SETTINGS = {
  ipRequestsPerMinute: ["MIRABASE_KNOWLEDGE_REPOS_IP_RPM", 60],
  ipCallsPerDay: ["MIRABASE_KNOWLEDGE_REPOS_IP_CALLS_PER_DAY", 500],
  repoCallsPerMinute: ["MIRABASE_KNOWLEDGE_REPOS_REPO_RPM", 300],
  answersPerDay: ["MIRABASE_KNOWLEDGE_REPOS_ANSWERS_PER_DAY", 0],
} as const satisfies Record<keyof KnowledgeRepoLimits, readonly [string, number]>

const Text = (max: number) => z.string().trim().min(1).max(max)

const RepoSchema = z.object({
  /** Name of the curating account, the part after `@` in the address. */
  owner: z.string().regex(/^[a-z0-9][a-z0-9-]{0,38}$/u),
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/u),
  space_id: Text(256),
  /**
   * Name of the environment variable holding the key. The key must be read-only (`knowledge:read`, plus
   * `knowledge:answer` when answers are on) and bound to `space_id`.
   */
  key_env: z.string().regex(KEY_ENV_PATTERN),
  title: Text(120),
  description: Text(600),
  license: z.object({ spdx: Text(64), name: Text(120), url: z.url().max(500) }).strict(),
  source: z.object({ name: Text(200), url: z.url().max(500) }).strict(),
  /** Attribution to use when citing, placed verbatim in the handshake instructions and in every tool result. */
  attribution: Text(300),
  /**
   * Whether this repository offers `mira.answer` (also requires `MIRABASE_KNOWLEDGE_REPOS_ANSWERS_PER_DAY` above 0).
   * Off by default.
   */
  answer: z.boolean().optional(),
}).strict()

const FileSchema = z.object({ repos: z.array(RepoSchema).min(1).max(20) }).strict()

export type KnowledgeRepo = Omit<z.infer<typeof RepoSchema>, "key_env" | "answer"> & {
  readonly answer: boolean
  /** The key held by the server. In memory only: not in `engine.env` and not in logs. */
  readonly key: string
}

export type KnowledgeReposConfig = {
  readonly repos: readonly KnowledgeRepo[]
  readonly limits: KnowledgeRepoLimits
  /**
   * Secret for the counting key of anonymous callers (a keyed hash of the IP prefix and the client family name). A
   * credential, so not in `engine.env`.
   */
  readonly secret: string
  /**
   * Which entry from the end of `X-Forwarded-For` to take, the same variable as the console: `MIRABASE_CLIENT_IP_HOPS`.
   */
  readonly clientIpHops: number
  /** How the client address is derived, shared with the console (`trusted-proxy.ts`). */
  readonly trustedProxy: TrustedProxy
}

/** Messages name only the variable, never its value. */
export class KnowledgeReposConfigurationError extends Error {
  override readonly name = "KnowledgeReposConfigurationError"
}

function nonNegativeInteger(env: Env, name: string, fallback: number): number {
  const raw = env[name]?.trim()
  if (raw === undefined || raw === "") return fallback
  const value = /^(?:0|[1-9]\d*)$/u.test(raw) ? Number(raw) : Number.NaN
  if (!Number.isSafeInteger(value)) throw new KnowledgeReposConfigurationError(`${name} must be a non-negative integer`)
  return value
}

function positive(env: Env, name: string, fallback: number): number {
  const value = nonNegativeInteger(env, name, fallback)
  if (value === 0) throw new KnowledgeReposConfigurationError(`${name} must be a positive integer`)
  return value
}

export function resolveKnowledgeRepoLimits(env: Env): KnowledgeRepoLimits {
  return {
    ipRequestsPerMinute: positive(env, ...LIMIT_SETTINGS.ipRequestsPerMinute),
    ipCallsPerDay: positive(env, ...LIMIT_SETTINGS.ipCallsPerDay),
    repoCallsPerMinute: positive(env, ...LIMIT_SETTINGS.repoCallsPerMinute),
    answersPerDay: nonNegativeInteger(env, ...LIMIT_SETTINGS.answersPerDay),
  }
}

/**
 * Called only when the developer API is on. `undefined` means no public knowledge repositories, and the route is not
 * registered. A mistake (a switch that is not on/off, an unreadable or invalid manifest, an unset key variable, a
 * duplicate repository) fails at startup instead of silently dropping a repository. `readFile` is replaceable for tests
 * only.
 */
export function resolveKnowledgeReposConfig(
  env: Env,
  readFile: (path: string) => string = (path) => readFileSync(path, "utf8"),
): KnowledgeReposConfig | undefined {
  const value = env[KNOWLEDGE_REPOS_ENV]?.trim()
  if (value === undefined || value === "" || value === "off") return undefined
  if (value !== "on") throw new KnowledgeReposConfigurationError(`${KNOWLEDGE_REPOS_ENV} must be on or off`)
  const path = env[KNOWLEDGE_REPOS_FILE_ENV]?.trim()
  if (path === undefined || path === "") {
    throw new KnowledgeReposConfigurationError(`${KNOWLEDGE_REPOS_FILE_ENV} is required when ${KNOWLEDGE_REPOS_ENV} is on`)
  }
  const secret = env[KNOWLEDGE_REPOS_SECRET_ENV]?.trim() ?? ""
  if (secret.length < 32) {
    throw new KnowledgeReposConfigurationError(`${KNOWLEDGE_REPOS_SECRET_ENV} must be at least 32 characters when ${KNOWLEDGE_REPOS_ENV} is on`)
  }
  let parsed: z.infer<typeof FileSchema>
  try {
    parsed = FileSchema.parse(JSON.parse(readFile(path)))
  } catch (error) {
    const reason = error instanceof z.ZodError
      ? error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).slice(0, 3).join("; ")
      : error instanceof SyntaxError ? "not valid JSON" : "cannot be read"
    throw new KnowledgeReposConfigurationError(`${KNOWLEDGE_REPOS_FILE_ENV}: ${reason}`)
  }
  const trustedProxy = resolveTrustedProxy(env, (message) => new KnowledgeReposConfigurationError(message))
  const seen = new Set<string>()
  const repos = parsed.repos.map(({ key_env: keyEnv, answer, ...repo }) => {
    const address = `${repo.owner}/${repo.slug}`
    if (seen.has(address)) throw new KnowledgeReposConfigurationError(`${KNOWLEDGE_REPOS_FILE_ENV}: @${address} is listed twice`)
    seen.add(address)
    const key = env[keyEnv]?.trim()
    if (key === undefined || key === "") throw new KnowledgeReposConfigurationError(`${keyEnv} is required for @${address}`)
    return { ...repo, answer: answer === true, key }
  })
  return {
    repos,
    limits: resolveKnowledgeRepoLimits(env),
    secret,
    clientIpHops: trustedProxy.hops,
    trustedProxy,
  }
}

/**
 * The limit variables are not credentials and may be on the `engine.env` allowlist; they are listed here for the
 * environment variable reference.
 */
export const KNOWLEDGE_REPO_LIMIT_ENV_KEYS = Object.values(LIMIT_SETTINGS).map(([name]) => name)
