import type { AnswerProvider } from "../adapters/llm.js"
import { createMemoryObjectStore, type ObjectStore } from "../object-store/index.js"
import { processUntilIdle } from "../ingest.js"
import { textParsers } from "../ingest/distill-test-support.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { branchClient, type BranchClient } from "./branch-test-support.js"
import { FILE_ENV, fileClient, type FileClient, type Json } from "./file-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"
import { ok } from "./write-root-test-support.js"

// Test fixture for the read root. Alice owns the Space; the human editor carol and the Agent (`principal-editor`,
// `direct` mode) both have the read root `/team` and no write root, so the effective write root is the read root.
// Outside it are `/outside.md` and `/other/x.md`, each with a word in its text that appears nowhere else, which the
// retrieval assertions rely on. Roots are set through the real member API.

export const SPACE = `/v2/spaces/${TREE_SPACE}`
export const MEMBERS = `${SPACE}/members`
export const OPERATIONS = `${SPACE}/tree/operations`
export const CHANGES = `${SPACE}/changes`
export const TREE = `${SPACE}/tree`

export const ENV = { ...FILE_ENV, MIRABASE_AUTO_SUMMARIZE: "off", MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "0" }

/** A word that appears only outside the read root: seeing it in retrieval is a leak. */
export const OUTSIDE_WORD = "猕猴桃协议"
export const INSIDE_WORD = "蓝莓协议"

export type ReadWorld = {
  readonly fixture: ApiKeyFixture
  readonly app: ApiKeyFixture["app"]
  readonly admin: SeededApiKey
  readonly carol: SeededApiKey
  readonly agent: SeededApiKey
  readonly files: FileClient
  readonly scoped: FileClient
  readonly branches: BranchClient
}

/**
 * Opens the fixture. The answer guard needs a stub model that copies the evidence it receives into the answer, so an
 * out-of-root word in the response means it reached the model.
 */
export async function openReadWorld(
  options: {
    readonly answerer?: AnswerProvider
    readonly captureOriginStore?: "object"
    /** Tests that inspect the object store directly (export artifacts) pass their own. */
    readonly objectStore?: ObjectStore
  } = {},
): Promise<ReadWorld> {
  const fixture = await createApiKeyFixture({
    objectStore: options.objectStore ?? createMemoryObjectStore(), engineEnv: ENV, searchIndex: new FakeSearchIndex(),
    entryCentroidIndex: new FakeEntryCentroidIndex(), parsers: textParsers(),
    ...(options.answerer === undefined ? {} : { answerer: options.answerer }),
    ...(options.captureOriginStore === undefined ? {} : { captureOriginStore: options.captureOriginStore }),
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['agent'] WHERE id = 'principal-editor'")
  const admin = await fixture.seedKey({ principalId: "principal-alice" })
  const carol = await fixture.seedKey({ principalId: "principal-carol" })
  const agent = await fixture.seedKey({ principalId: "principal-editor" })
  const app = fixture.appWithEnv(ENV)
  const world: ReadWorld = {
    fixture, app, admin, carol, agent,
    files: fileClient(app, () => admin.token),
    scoped: fileClient(app, () => carol.token),
    branches: branchClient(() => app, () => admin.token),
  }
  await world.files.write("/team/in.md", `inside ${INSIDE_WORD}`)
  await world.files.write("/team/sub/deep.md", "deep")
  await world.files.write("/outside.md", `outside ${OUTSIDE_WORD}`)
  await world.files.write("/other/x.md", "other")
  await setMember(world, "principal-carol", { role: "editor", read_root: "/team" })
  await setMember(world, "principal-editor", { role: "editor", write_mode: "direct", read_root: "/team" })
  await processUntilIdle(fixture.engine)
  return world
}

export function send(
  world: ReadWorld,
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

export async function setMember(world: ReadWorld, principalId: string, body: Json, token = world.admin.token): Promise<Json> {
  return ok(await send(world, "PUT", `${MEMBERS}/${principalId}`, body, token))
}

export async function entryIdOf(world: ReadWorld, path: string): Promise<string> {
  const body = await ok<{ id: string }>(await world.files.get(path, "&view=meta"))
  return body.id
}

export async function jobIdOf(world: ReadWorld, entryId: string): Promise<string> {
  const row = (await world.fixture.admin.query<{ id: string }>("SELECT id FROM jobs WHERE entry_id = $1 ORDER BY created_at LIMIT 1", [entryId])).rows[0]
  if (row === undefined) throw new Error(`no job for ${entryId}`)
  return row.id
}

export type Change = { readonly op: string; readonly entry_id: string; readonly path?: string }
export type ChangePage = { readonly data: readonly Change[]; readonly cursor: string; readonly has_more: boolean }

/** Returns the current cursor: without `cursor` the feed starts from now. */
export async function changesCursor(world: ReadWorld, token: string): Promise<string> {
  return (await ok<ChangePage>(await send(world, "GET", CHANGES, undefined, token))).cursor
}

export async function readChangesPage(world: ReadWorld, token: string, cursor: string, query = ""): Promise<ChangePage> {
  return ok<ChangePage>(await send(world, "GET", `${CHANGES}?cursor=${encodeURIComponent(cursor)}${query}`, undefined, token))
}
