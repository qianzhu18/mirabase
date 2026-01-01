import { readFileSync } from "node:fs"
import { isAbsolute } from "node:path"

import { z } from "zod"

import { EngineError } from "../engine-error.js"
import { CONTEXT_TIERS, type ContextTier } from "./context-router/plan.js"

/**
 * Caller controls and retrieval profiles for the developer API (search, context, answer).
 *
 * Controls are optional request fields: `tier`, `rerank`, `min_score`, `max_per_entry`. When omitted, behavior is
 * unchanged.
 *
 * A profile is a named set of controls declared by the deployment; callers select it with `profile`. Profiles are
 * declared in `MIRABASE_RETRIEVAL_PROFILES` (inline JSON, or the absolute path of a JSON file):
 *
 * ```json
 * {
 *   "version": "mirabase.retrieval-profiles/1",
 *   "profiles": { "precise": { "min_score": 0.3, "max_per_entry": 1 }, "cheap": { "tier": "fast" } },
 *   "tenants": { "<tenant id>": { "profiles": { "wide": { "candidates_per_branch": 48, "rerank_pool": 48 } }, "default": "precise" } },
 *   "spaces": { "<Space id>": { "default": "cheap" } }
 * }
 * ```
 *
 * Precedence: request fields > profile > deployment defaults. Without a named profile, the default profile shared by
 * all requested Spaces is used, otherwise the tenant default, otherwise none. A tenant profile overrides a global one
 * with the same name.
 *
 * A profile changes only retrieval width, whether to rerank and the cutoffs (the fields on `RecallPolicy`). It cannot
 * change permissions, step order or the authorization recheck: those steps do not read profiles. Widths are bounded by
 * `MAX_PROFILE_WIDTH`, and an invalid configuration fails at startup.
 */

export const RETRIEVAL_PROFILES_ENV = "MIRABASE_RETRIEVAL_PROFILES"
export const RETRIEVAL_PROFILES_VERSION = "mirabase.retrieval-profiles/1"
/**
 * Upper bound of the two widths in a profile. The default is 24; wider pools increase the text sent per rerank and the
 * cost of sorting lexical candidates.
 */
export const MAX_PROFILE_WIDTH = 100
/** Upper bound of the per-entry maximum in a request; equal to the `limit` cap of search. */
export const MAX_PER_ENTRY = 50

const ProfileName = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/u, "profile names are 1 to 64 of a-z, 0-9, '-', '_', starting with a letter")

const ProfileSchema = z.object({
  /** Human-readable description; not returned in responses. */
  description: z.string().max(500).optional(),
  tier: z.enum(CONTEXT_TIERS).optional(),
  rerank: z.boolean().optional(),
  min_score: z.number().min(0).max(1).optional(),
  max_per_entry: z.number().int().min(1).max(MAX_PER_ENTRY).optional(),
  candidates_per_branch: z.number().int().min(1).max(MAX_PROFILE_WIDTH).optional(),
  rerank_pool: z.number().int().min(1).max(MAX_PROFILE_WIDTH).optional(),
}).strict()

const CatalogSchema = z.object({
  version: z.literal(RETRIEVAL_PROFILES_VERSION).optional(),
  profiles: z.record(ProfileName, ProfileSchema).default({}),
  tenants: z.record(z.string().min(1).max(256), z.object({
    profiles: z.record(ProfileName, ProfileSchema).optional(),
    default: ProfileName.optional(),
  }).strict()).default({}),
  spaces: z.record(z.string().min(1).max(256), z.object({ default: ProfileName }).strict()).default({}),
}).strict()

type ProfileConfig = z.infer<typeof ProfileSchema>
export type RetrievalProfileCatalog = z.infer<typeof CatalogSchema>

/** Controls in effect for one request. All optional: an absent field means the deployment default. */
export type RetrievalKnobs = {
  /** Name of the profile in effect; absent when none is used. */
  readonly profile?: string
  readonly tier?: ContextTier
  readonly rerank?: boolean
  readonly minScore?: number
  readonly maxPerEntry?: number
  readonly candidatesPerBranch?: number
  readonly rerankPool?: number
}

/** Controls in the request body (the field names shared by the three retrieval requests). */
export type RetrievalKnobInput = {
  readonly profile?: string | undefined
  readonly tier?: ContextTier | undefined
  readonly rerank?: boolean | undefined
  readonly min_score?: number | undefined
  readonly max_per_entry?: number | undefined
}

const EMPTY_CATALOG: RetrievalProfileCatalog = { profiles: {}, tenants: {}, spaces: {} }
const parsed = new Map<string, RetrievalProfileCatalog>()

/**
 * Parses `MIRABASE_RETRIEVAL_PROFILES`. A given value is parsed once (a file is read once); an invalid value fails at
 * startup.
 */
export function retrievalProfileCatalog(env: Readonly<Record<string, string | undefined>>): RetrievalProfileCatalog {
  const raw = env[RETRIEVAL_PROFILES_ENV]?.trim() ?? ""
  if (raw === "") return EMPTY_CATALOG
  const cached = parsed.get(raw)
  if (cached !== undefined) return cached
  let text: string
  if (raw.startsWith("{")) {
    text = raw
  } else {
    if (!isAbsolute(raw)) throw new Error(`${RETRIEVAL_PROFILES_ENV} must be inline JSON or an absolute path to a JSON file`)
    try {
      text = readFileSync(raw, "utf8")
    } catch {
      throw new Error(`${RETRIEVAL_PROFILES_ENV}: cannot read ${raw}`)
    }
  }
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    throw new Error(`${RETRIEVAL_PROFILES_ENV} is not valid JSON`)
  }
  const result = CatalogSchema.safeParse(json)
  if (!result.success) {
    const issue = result.error.issues[0]
    throw new Error(`${RETRIEVAL_PROFILES_ENV}: ${issue?.path.join(".") ?? ""} ${issue?.message ?? "is invalid"}`.trim())
  }
  const catalog = result.data
  // A default profile must be declared: otherwise every request of that tenant would fail with 422 for a configuration
  // error.
  for (const [tenant, config] of Object.entries(catalog.tenants)) {
    if (config.default !== undefined && config.profiles?.[config.default] === undefined && catalog.profiles[config.default] === undefined) {
      throw new Error(`${RETRIEVAL_PROFILES_ENV}: tenants.${tenant}.default names an undeclared profile "${config.default}"`)
    }
  }
  for (const [space, config] of Object.entries(catalog.spaces)) {
    const declared = catalog.profiles[config.default] !== undefined
      || Object.values(catalog.tenants).some((tenant) => tenant.profiles?.[config.default] !== undefined)
    if (!declared) throw new Error(`${RETRIEVAL_PROFILES_ENV}: spaces.${space}.default names an undeclared profile "${config.default}"`)
  }
  parsed.set(raw, catalog)
  return catalog
}

function lookup(catalog: RetrievalProfileCatalog, tenant: string, name: string): ProfileConfig | undefined {
  return catalog.tenants[tenant]?.profiles?.[name] ?? catalog.profiles[name]
}

/** Chooses the profile for a request: the named one, or the Space or tenant default. An unknown name is a 422. */
function chooseProfile(
  catalog: RetrievalProfileCatalog, tenant: string, spaces: readonly string[], requested: string | undefined,
): { readonly name: string; readonly config: ProfileConfig } | undefined {
  if (requested !== undefined) {
    const config = lookup(catalog, tenant, requested)
    if (config === undefined) throw new EngineError("validation_error", 422, `profile "${requested}" is not declared on this deployment`, "profile")
    return { name: requested, config }
  }
  const spaceDefaults = new Set(spaces.map((space) => catalog.spaces[space]?.default))
  const [spaceDefault] = spaceDefaults
  const name = spaces.length > 0 && spaceDefaults.size === 1 && spaceDefault !== undefined
    ? spaceDefault
    : catalog.tenants[tenant]?.default
  if (name === undefined) return undefined
  const config = lookup(catalog, tenant, name)
  return config === undefined ? undefined : { name, config }
}

/**
 * Merges request controls with the profile. Request fields win and the conflicting profile field is dropped: `rerank:
 * false` in the request drops the profile's `min_score`; `rerank: true` drops the profile's `tier: "fast"`. An
 * inconsistent request is a 422: `fast` with rerank (it calls no model), or a minimum score without rerank (there is no
 * relevance score).
 */
export function resolveRetrievalKnobs(
  env: Readonly<Record<string, string | undefined>>,
  tenant: string,
  spaces: readonly string[],
  input: RetrievalKnobInput,
): RetrievalKnobs {
  if (input.tier === "fast" && input.rerank === true) {
    throw new EngineError("validation_error", 422, "rerank: true needs tier standard or deep; tier fast uses no model", "rerank")
  }
  if (input.min_score !== undefined && (input.rerank === false || input.tier === "fast")) {
    throw new EngineError(
      "validation_error", 422,
      "min_score needs reranking: scores are relevance only after a rerank, so it cannot combine with rerank: false or tier fast",
      "min_score",
    )
  }
  const chosen = chooseProfile(retrievalProfileCatalog(env), tenant, spaces, input.profile)
  const profile = chosen?.config
  // A request that asks for rerank or a minimum score drops the profile's `fast`; a request that disables rerank or
  // asks for `fast` drops the profile's minimum score.
  const wantsModel = input.rerank === true || input.min_score !== undefined
  const tier = input.tier ?? (wantsModel && profile?.tier === "fast" ? undefined : profile?.tier)
  const rerank = input.rerank ?? (input.min_score !== undefined && profile?.rerank === false ? undefined : profile?.rerank)
  const noRelevance = rerank === false || tier === "fast"
  const minScore = input.min_score ?? (noRelevance ? undefined : profile?.min_score)
  return {
    ...(chosen === undefined ? {} : { profile: chosen.name }),
    ...pick("tier", tier),
    ...pick("rerank", tier === "fast" && input.rerank === undefined ? undefined : rerank),
    ...pick("minScore", minScore),
    ...pick("maxPerEntry", input.max_per_entry ?? profile?.max_per_entry),
    ...pick("candidatesPerBranch", profile?.candidates_per_branch),
    ...pick("rerankPool", profile?.rerank_pool),
  }
}

function pick<K extends keyof RetrievalKnobs>(key: K, value: RetrievalKnobs[K] | undefined): Partial<Pick<RetrievalKnobs, K>> {
  return value === undefined ? {} : { [key]: value } as Pick<RetrievalKnobs, K>
}

/** Whether this retrieval calls a model and reranks. `fast` does neither. */
export function knobsSemantic(knobs: RetrievalKnobs | undefined): boolean {
  return knobs?.tier !== "fast"
}

export function knobsRerank(knobs: RetrievalKnobs | undefined): boolean {
  return knobsSemantic(knobs) && knobs?.rerank !== false
}

/**
 * Hard per-entry cap: drops results after the Nth of one entry in rank order. `diversify` in the selection stage is a
 * soft cap (it backfills when no other entry remains); when the caller asks for a cap, the backfilled ones are dropped
 * too. Hits for which `keep` is true take no slot and are never dropped (named files, just-written entries).
 */
export function capPerEntry<T>(hits: readonly T[], max: number, entryOf: (hit: T) => string, keep: (hit: T) => boolean = () => false): T[] {
  const used = new Map<string, number>()
  return hits.filter((hit) => {
    if (keep(hit)) return true
    const entry = entryOf(hit)
    const count = used.get(entry) ?? 0
    if (count >= max) return false
    used.set(entry, count + 1)
    return true
  })
}
