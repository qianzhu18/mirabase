import { createHash } from "node:crypto"

import type { FactExtractor } from "../adapters/llm.js"
import type { DreamJudge, DreamJudgeResult } from "../dreaming/d4-judge.js"
import { DREAM_JUDGE_PROMPT_VERSION } from "../dreaming/d4-judge.js"
import { createApiKeyFixture, type ApiKeyFixture } from "./api-key-test-support.js"
import {
  DREAMING_ENV, dreamingFixtureOptions, factIdOf, ok, openDreamWorld, send, SETTINGS, TREE_SPACE, TREE_TENANT, writeAndDistill,
  type Dream, type DreamWorld,
} from "./dreams-test-support.js"
import { runMemoryDreams } from "../dreaming/index.js"

// Shared fixture for the D4 tests: real routes, a real key, a real database and a real worker; the judge is a stub and
// no real model request is sent. The fixture attaches entity mentions in SQL: distillation is scripted and produces no
// entities, while nomination reads `claims` → `claim_evidence` → `entity_mentions`.

export const D4_ENV = { ...DREAMING_ENV, MIRABASE_MEMORY_DREAM_D4: "on" } as const

export type ScriptedJudge = DreamJudge & {
  readonly prompts: string[]
}

/** Stub judge: `answer` returns a result for the prompt, and every prompt is recorded. */
export function scriptedJudge(
  answer: (prompt: string, signal: AbortSignal, ids: readonly string[]) => DreamJudgeResult | Promise<DreamJudgeResult>,
  options: { readonly configured?: boolean; readonly model?: string } = {},
): ScriptedJudge {
  const prompts: string[] = []
  return {
    configured: options.configured ?? true,
    promptVersion: DREAM_JUDGE_PROMPT_VERSION,
    model: options.model ?? "test-model",
    prompts,
    judge: async (prompt, signal) => {
      prompts.push(prompt)
      const parsed = JSON.parse(prompt) as { members: { id: string }[] }
      return answer(prompt, signal, parsed.members.map((member) => member.id))
    },
  }
}

export const USAGE = { modelCalls: 1, promptChars: 1000, completionChars: 200, estimatedTokens: 600 } as const

export function generated(body: unknown): DreamJudgeResult {
  return { kind: "generated", json: typeof body === "string" ? body : JSON.stringify(body), usage: USAGE }
}

export type D4World = DreamWorld & { readonly judge: ScriptedJudge }

export async function openD4World(
  judge: ScriptedJudge,
  env: Readonly<Record<string, string>> = D4_ENV,
  overrides: { readonly distiller?: FactExtractor } = {},
): Promise<{ readonly fixture: ApiKeyFixture; readonly world: D4World }> {
  const options = dreamingFixtureOptions()
  const fixture = await createApiKeyFixture({
    ...options, engineEnv: env, engineOverrides: { ...(options.engineOverrides ?? {}), ...overrides, dreamJudge: judge },
  })
  const world = await openDreamWorld(fixture)
  return { fixture, world: { ...world, judge, app: fixture.appWithEnv(env) } }
}

export async function setD4(world: DreamWorld, mode: "off" | "shadow" | "propose"): Promise<void> {
  await ok(await send(world, "PATCH", SETTINGS, { d4: mode }))
}

/**
 * Attaches an entity mention to the evidence of these facts' current claims: the `entity` nomination signal reads them.
 */
export async function linkEntity(world: Pick<DreamWorld, "fixture">, factIds: readonly string[], name: string): Promise<void> {
  const entityId = `ent_${createHash("sha256").update(name).digest("hex").slice(0, 16)}`
  const { admin } = world.fixture
  await admin.query(
    `INSERT INTO canonical_entities (id, tenant, entity_type, display_name, normalized_name, normalizer_version)
     VALUES ($1, $2, 'person', $3, lower($3), 'test') ON CONFLICT (tenant, entity_type, normalized_name) DO NOTHING`,
    [entityId, TREE_TENANT, name],
  )
  for (const factId of factIds) {
    const inserted = await admin.query(
      `INSERT INTO entity_mentions (id, tenant, entity_id, observation_id, surface_text, extraction_activity)
       SELECT 'men_' || md5($2 || ce.observation_id || $3), c.tenant, $2, ce.observation_id, $4, 'test'
         FROM claims AS c JOIN claim_evidence AS ce ON ce.tenant = c.tenant AND ce.claim_id = c.id
        WHERE c.tenant = $1 AND c.source_fact_id = $3 AND c.recorded_to IS NULL
       ON CONFLICT (id) DO NOTHING
       RETURNING 1`,
      [TREE_TENANT, entityId, factId, name],
    )
    if (inserted.rows.length === 0) throw new Error(`fact ${factId} has no evidence to hang an entity on`)
  }
}

/**
 * Two files with two to-do facts about the same subject (same kind, one shared entity), nominated as a pair. Returns
 * `{left, right}`.
 */
export async function seedPair(
  world: D4World,
  input: {
    readonly first?: string; readonly second?: string; readonly pathPrefix?: string; readonly entity?: string
    /**
     * Where the two files go (read root cases need different directories). Defaults to `<pathPrefix>-a.md` and
     * `<pathPrefix>-b.md`.
     */
    readonly paths?: readonly [string, string]
  } = {},
): Promise<{ readonly left: string; readonly right: string; readonly leftEntry: string; readonly rightEntry: string }> {
  const first = input.first ?? "把部署环境切到东京"
  const second = input.second ?? "把部署环境切到新加坡"
  const prefix = input.pathPrefix ?? "/notes/d4"
  const leftEntry = await writeAndDistill(world, input.paths?.[0] ?? `${prefix}-a.md`, "晨会过了一遍进度", first)
  const rightEntry = await writeAndDistill(world, input.paths?.[1] ?? `${prefix}-b.md`, "晨会过了一遍发布清单", second)
  const left = await factIdOf(world, leftEntry, `要做：${first}`)
  const right = await factIdOf(world, rightEntry, `要做：${second}`)
  await linkEntity(world, [left, right], input.entity ?? "部署环境")
  return { left, right, leftEntry, rightEntry }
}

/**
 * The model answers with a relation; each quote is the fact's statement without its prefix, which appears in the text.
 */
export function answering(relation: "same" | "conflict" | "unrelated" | "supersede", newer?: "left" | "right"): ScriptedJudge {
  return scriptedJudge((prompt, _signal, ids) => {
    const members = (JSON.parse(prompt) as { members: { id: string; statement: string }[] }).members
    const quoteOf = (id: string): string => (members.find((member) => member.id === id)?.statement ?? "").replace(/^[^：]*：/u, "")
    const chosen = newer === undefined ? undefined : ids[newer === "left" ? 0 : 1]
    return generated({
      relation, ...(chosen === undefined ? {} : { newer: chosen }),
      evidence: ids.map((id) => ({ memory_id: id, quote: quoteOf(id) })), times: [],
    })
  })
}

/** A model reply of "same", quoting each fact's own sentence. */
export function sameOutput(ids: readonly string[], quoteOf: (id: string) => string): unknown {
  return { relation: "same", evidence: ids.map((id) => ({ memory_id: id, quote: quoteOf(id) })), times: [] }
}

export async function dreamD4(world: D4World, options: Parameters<typeof runMemoryDreams>[1] = {}): Promise<Dream> {
  const id = (await ok<{ job_id: string }>(await send(world, "POST", `/v2/spaces/${TREE_SPACE}/memory/dreams`, {}), 202)).job_id
  await runMemoryDreams(world.fixture.engine, { schedule: false, ...options })
  return ok<Dream & { d4?: Readonly<Record<string, unknown>> }>(await send(world, "GET", `/v2/memory/dreams/${id}`))
}
