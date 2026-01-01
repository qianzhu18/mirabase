import { expect } from "vitest"

import { runTreeJobs, type TreeJobHooks } from "../cloud-api/tree-jobs/index.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { branchClient, type BranchClient } from "./branch-test-support.js"
import { errorOf, FILE_ENV, fileClient, type FileClient, type Json } from "./file-test-support.js"
import { TREE_SPACE, TREE_TENANT } from "./tree-test-support.js"

// Test fixture for async subtree jobs. Alice is the owner and carol an editor inserted directly into `space_acl`.
// The executor does not run in the background: tests call `runTreeJobs` and the `afterChunk` hook decides the
// interleaving, with no sleeping.

export const SPACE = `/v2/spaces/${TREE_SPACE}`
export const OPERATIONS = `${SPACE}/tree/operations`
export const ASYNC = { prefer: "respond-async" } as const

export type World = {
  readonly fixture: ApiKeyFixture
  readonly app: ApiKeyFixture["app"]
  readonly admin: SeededApiKey
  readonly carol: SeededApiKey
  readonly files: FileClient
  readonly branches: BranchClient
}

export async function openWorld(): Promise<World> {
  const fixture = await createApiKeyFixture({
    engineEnv: FILE_ENV, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  await fixture.admin.query(
    "INSERT INTO space_acl (tenant, space_id, principal_id, role) VALUES ($1, $2, 'principal-carol', 'editor')",
    [TREE_TENANT, TREE_SPACE],
  )
  const admin = await fixture.seedKey({ principalId: "principal-alice" })
  const carol = await fixture.seedKey({ principalId: "principal-carol" })
  const app = fixture.appWithEnv(FILE_ENV)
  return {
    fixture, app, admin, carol,
    files: fileClient(app, () => admin.token),
    branches: branchClient(() => app, () => admin.token),
  }
}

export function send(world: World, method: string, path: string, body?: unknown, token = world.admin.token, headers: Readonly<Record<string, string>> = {}): Promise<Response> {
  return Promise.resolve(world.app.request(path, {
    method, headers: keyHeaders(token, headers), ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }))
}

export function apply(world: World, operations: readonly Json[], headers: Readonly<Record<string, string>> = {}, token = world.admin.token): Promise<Response> {
  return send(world, "POST", OPERATIONS, { operations }, token, headers)
}

/** Creates `count` empty directories under `base`, 200 `mkdir` operations per request. */
export async function mkdirs(world: World, base: string, count: number): Promise<void> {
  for (let start = 0; start < count; start += 200) {
    const operations: Json[] = []
    for (let index = start; index < Math.min(count, start + 200); index += 1) {
      operations.push({ op: "mkdir", path: `${base}/d${String(index).padStart(4, "0")}` })
    }
    const response = await apply(world, operations)
    expect(response.status, await response.clone().text()).toBe(200)
  }
}

export async function refused(response: Response, status: number, code: string, field?: string): Promise<Json> {
  expect(response.status, await response.clone().text()).toBe(status)
  const error = await errorOf(response)
  expect(error["code"]).toBe(code)
  if (field !== undefined) expect(error["field"]).toBe(field)
  return error
}

/**
 * Expects a 202 receipt: `Location` points to the job and `Preference-Applied` confirms the preference. Returns the job
 * id.
 */
export async function queued(response: Response): Promise<string> {
  expect(response.status, await response.clone().text()).toBe(202)
  const body = await response.json() as { job_id: string }
  expect(body.job_id).toMatch(/^tjb_[0-9a-f]{16}$/u)
  expect(response.headers.get("location")).toBe(`/v2/jobs/${body.job_id}`)
  expect(response.headers.get("preference-applied")).toBe("respond-async")
  return body.job_id
}

export type JobBody = {
  readonly id: string
  readonly status: string
  readonly stage: string
  readonly space_id: string
  readonly progress: { readonly done: number; readonly total?: number }
  readonly result?: Json
  readonly error?: { readonly code: string; readonly message: string; readonly field?: string }
}

export async function job(world: World, jobId: string, token = world.admin.token): Promise<JobBody> {
  const response = await send(world, "GET", `/v2/jobs/${jobId}`, undefined, token)
  expect(response.status, await response.clone().text()).toBe(200)
  return await response.json() as JobBody
}

export function run(world: World, hooks?: TreeJobHooks): Promise<number> {
  return runTreeJobs(world.fixture.engine, hooks === undefined ? {} : { hooks })
}

export async function count(world: World, sql: string, params: readonly unknown[] = []): Promise<number> {
  return (await world.fixture.admin.query<{ count: number }>(`SELECT count(*)::int AS count FROM (${sql}) AS rows`, params)).rows[0]?.count ?? 0
}

export function nodes(world: World): Promise<number> {
  return count(world, "SELECT 1 FROM path_nodes WHERE space_id = $1", [TREE_SPACE])
}

/** Expires the lease, as after 60 seconds with a dead executor. Time is changed only in the database. */
export async function expireLease(world: World, jobId: string): Promise<void> {
  await world.fixture.admin.query(
    "UPDATE tree_jobs SET lease_expires_at = now() - interval '1 second', next_run_at = now() - interval '1 second' WHERE id = $1",
    [jobId],
  )
}

export class SimulatedCrash extends Error {
  override readonly name = "SimulatedCrash"
}

/**
 * Throws after chunk `n` commits: the executor lets go as if the process died, leaving the job row and lease untouched.
 */
export function crashAfter(n: number): TreeJobHooks {
  return {
    afterChunk: ({ chunk }) => {
      if (chunk === n) throw new SimulatedCrash(`crash after chunk ${String(n)}`)
    },
  }
}
