import { expect } from "vitest"

import type { ExtractionResult, FactExtractor } from "../adapters/llm.js"
import { runMemoryDreams, type DreamHooks } from "../dreaming/index.js"
import { processUntilIdle } from "../ingest.js"
import { distillationReply, scriptedClassifier, textParsers } from "../ingest/distill-test-support.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { fileClient, type FileClient, type Json } from "./file-test-support.js"
import { TREE_ENV, TREE_SPACE, TREE_TENANT } from "./tree-test-support.js"

// Shared fixture for the memory consolidation tests: real routes, key, database and worker; the model is scripted,
// producing one fact per sentence with that sentence as the quote. A lost quote is simulated by changing the fact's
// `sources` to words absent from the text, which is the case D1 looks for (a quote the model got wrong or chunking cut
// apart); the text itself is immutable.

export const DREAMING_ENV = {
  ...TREE_ENV,
  MIRABASE_MEMORY_DREAMING: "on",
  MIRABASE_AUTO_SUMMARIZE: "off",
  MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "0",
  MIRABASE_AUTO_DISTILL_DELAY_SECONDS: "0",
} as const

export const SPACE = `/v2/spaces/${TREE_SPACE}`
export const DREAMS = `${SPACE}/memory/dreams`
export const SETTINGS = `${SPACE}/memory/settings`
export const MEMBERS = `${SPACE}/members`

/**
 * The first line of a file event's text is the file name; the scripted model produces one fact per sentence and must
 * start from the second line.
 */
const scriptedReply = (prompt: string): string => distillationReply(prompt.replace(/"text":"[^"\\]*\\n/u, "\"text\":\""))

export const distiller: FactExtractor = {
  configured: true,
  extractFacts: (prompt: string): Promise<ExtractionResult> => Promise.resolve({ kind: "generated", json: scriptedReply(prompt) }),
}

export function dreamingFixtureOptions(dataDir?: string): NonNullable<Parameters<typeof createApiKeyFixture>[0]> {
  return {
    engineEnv: DREAMING_ENV, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
    parsers: textParsers(), classifier: scriptedClassifier(), engineOverrides: { distiller },
    ...(dataDir === undefined ? {} : { dataDir }),
  }
}

export type DreamWorld = {
  readonly fixture: ApiKeyFixture
  readonly app: ApiKeyFixture["app"]
  /** Space owner. */
  readonly admin: SeededApiKey
  /** Human editor with no roots. */
  readonly carol: SeededApiKey
  /** Agent principal `principal-editor`, editor in `direct` mode. */
  readonly agent: SeededApiKey
  readonly files: FileClient
}

export async function openDreamWorld(fixture: ApiKeyFixture): Promise<DreamWorld> {
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['agent'] WHERE id = 'principal-editor'")
  const admin = await fixture.seedKey({ principalId: "principal-alice" })
  const carol = await fixture.seedKey({ principalId: "principal-carol" })
  const agent = await fixture.seedKey({ principalId: "principal-editor" })
  const app = fixture.appWithEnv(DREAMING_ENV)
  const world: DreamWorld = { fixture, app, admin, carol, agent, files: fileClient(app, () => admin.token) }
  await ok(await send(world, "PUT", `${MEMBERS}/principal-carol`, { role: "editor" }))
  await ok(await send(world, "PUT", `${MEMBERS}/principal-editor`, { role: "editor", write_mode: "direct" }))
  return world
}

export function send(
  world: Pick<DreamWorld, "app" | "admin">,
  method: string,
  path: string,
  body?: unknown,
  token: string = world.admin.token,
  headers: Readonly<Record<string, string>> = {},
): Promise<Response> {
  return Promise.resolve(world.app.request(path, {
    method, headers: keyHeaders(token, headers), ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }))
}

export async function ok<T = Json>(response: Response, status = 200): Promise<T> {
  expect(response.status, await response.clone().text()).toBe(status)
  return await response.json() as T
}

export type Failure = { readonly status: number; readonly code: unknown; readonly field?: unknown }

export async function failureOf(response: Response): Promise<Failure> {
  const body = await response.json() as { error?: { code?: unknown; field?: unknown } }
  return { status: response.status, code: body.error?.code, ...(body.error?.field === undefined ? {} : { field: body.error.field }) }
}

/**
 * Writes a file and runs distillation to completion. Returns the entry id. The text has two sentences, giving a done
 * fact from `first` and a to-do fact from `second`.
 */
export async function writeAndDistill(world: DreamWorld, path: string, first: string, second: string): Promise<string> {
  await world.files.write(path, `${first}。\n${second}。`)
  await processUntilIdle(world.fixture.engine)
  const meta = await ok<{ id: string }>(await world.files.get(path, "&view=meta"))
  return meta.id
}

export async function factIdOf(world: DreamWorld, entryId: string, statement: string): Promise<string> {
  const row = (await world.fixture.admin.query<{ id: string }>(
    "SELECT id FROM facts WHERE strpos(id, $1) = 1 AND statement = $2", [`distill:${entryId}:`, statement],
  )).rows[0]
  if (row === undefined) throw new Error(`no fact: ${statement}`)
  return row.id
}

/** Replaces the quote with words absent from the text: D1 must judge it `quote_missing`. */
export async function breakQuote(world: DreamWorld, factId: string): Promise<void> {
  await world.fixture.admin.query(
    `UPDATE facts SET sources = jsonb_build_array(jsonb_build_object('rawEventId', split_part(id, ':', 2), 'quote', '正文里从来没有这一句'))
      WHERE id = $1`,
    [factId],
  )
}

/**
 * Applies the writes of a redistillation of the same version (caused by a changed prompt fingerprint): `ingestFacts`
 * rewrites statement and quote under the same id (`ON CONFLICT (id) DO UPDATE`), and the ledger gets a new fingerprint
 * and distillation time with the same version (`writeEntryDistillation`). The scripted model always gives the same
 * reply and cannot produce different content for one version, so the fixture writes those two rows directly. `quote`
 * defaults to the statement without its prefix, which appears in the text.
 */
export async function redistillSameVersion(
  world: DreamWorld,
  factId: string,
  input: { readonly statement?: string; readonly quote?: string } = {},
): Promise<void> {
  await world.fixture.admin.query(
    `UPDATE facts
        SET statement = COALESCE($2, statement),
            sources = jsonb_build_array(jsonb_build_object('rawEventId', split_part(id, ':', 2),
                        'quote', COALESCE($3, regexp_replace(COALESCE($2, statement), '^[^：]*：', ''))))
      WHERE id = $1`,
    [factId, input.statement ?? null, input.quote ?? null],
  )
  await world.fixture.admin.query(
    `UPDATE entry_distillations SET fingerprint = md5(fingerprint || clock_timestamp()::text), distilled_at = now()
      WHERE entry_id = split_part($1, ':', 2)`,
    [factId],
  )
}

/** Runs every queued run, without scheduling. */
export async function runDreams(world: Pick<DreamWorld, "fixture">, hooks?: DreamHooks, factLimit?: number): Promise<number> {
  return runMemoryDreams(world.fixture.engine, {
    schedule: false, ...(hooks === undefined ? {} : { hooks }), ...(factLimit === undefined ? {} : { factLimit }),
  })
}

export type Dream = {
  readonly id: string
  readonly space_id: string
  readonly scope: string
  readonly agent_principal_id?: string
  readonly status: string
  readonly trigger: string
  readonly undoable: boolean
  readonly undo_expires_at?: string
  readonly undone_at?: string
  readonly counts: Readonly<Record<string, number>>
  readonly view?: Readonly<Record<string, number>>
  readonly model_tokens: number
  readonly error?: { readonly code: string; readonly field?: string }
}

export async function startDream(world: DreamWorld, token: string = world.admin.token, body: Json = {}): Promise<string> {
  return (await ok<{ job_id: string }>(await send(world, "POST", DREAMS, body, token), 202)).job_id
}

/** Triggers a run, completes it and returns the report. */
export async function dream(world: DreamWorld, token: string = world.admin.token, body: Json = {}): Promise<Dream> {
  const id = await startDream(world, token, body)
  await runDreams(world)
  return ok<Dream>(await send(world, "GET", `/v2/memory/dreams/${id}`, undefined, token))
}

export async function undo(world: DreamWorld, id: string, token: string = world.admin.token): Promise<Response> {
  return send(world, "POST", `/v2/memory/dreams/${id}/undo`, {}, token)
}

export type Memory = { readonly id: string; readonly text: string; readonly dormant?: { readonly reason: string; readonly dream_id: string } }

/** Distilled facts the caller can see in this Space, by id. */
export async function memoriesOf(world: DreamWorld, token: string = world.admin.token): Promise<ReadonlyMap<string, Memory>> {
  const page = await ok<{ data: readonly Memory[] }>(await send(world, "GET", `/v2/memories?space_id=${TREE_SPACE}&limit=100`, undefined, token))
  return new Map(page.data.filter((memory) => memory.id.startsWith("distill:")).map((memory) => [memory.id, memory]))
}

export { TREE_SPACE, TREE_TENANT }
