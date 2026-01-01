import { gzipSync } from "node:zlib"

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"

import { runTreeJobs, sweepExportArtifacts, sweepFinishedTreeJobs } from "../cloud-api/tree-jobs/index.js"
import { processUntilIdle } from "../ingest.js"
import { createMirabaseTenantLifecyclePort, processPendingTenantDeletionCleanupForWorker } from "../tenancy/tenant-lifecycle.js"
import { ENV, entryIdOf, setMember, SPACE } from "./read-root-test-support.js"
import {
  archiveOf, B_IMPORTS, EXPORTS, IMPORTS, job, makeClaimable, memberNames, openTransferWorld, queued, rawTarHeader, run,
  send, SPACE_B, tarOf, uploadArchive, uploadLargeArchive, type TransferWorld,
} from "./transfers-test-support.js"
import { TREE_SPACE, TREE_TENANT } from "./tree-test-support.js"
import { ok } from "./write-root-test-support.js"
import { tarPadding, TAR_END } from "../imports/tar-writer.js"
import { keyHeaders } from "./api-key-test-support.js"
import type { Json } from "./file-test-support.js"

// Export and import. Fixture in `transfers-test-support.ts`: alice is the owner; carol (human) and the Agent
// (`principal-editor`, `direct`) have read root `/team`.
// Four files: /team/in.md, /team/sub/deep.md, /outside.md, /other/x.md.

let world: TransferWorld

beforeEach(async () => { world = await openTransferWorld() }, 120_000)
afterEach(async () => { await world.fixture.close() })

const ALL = ["/other/x.md", "/outside.md", "/team/in.md", "/team/sub/deep.md"]

async function exportJob(body: unknown = {}, token = world.admin.token): Promise<string> {
  return queued(await send(world, "POST", EXPORTS, body, token))
}

async function rawOf(path: string, files = world.files): Promise<string> {
  const response = await files.get(path)
  expect(response.status, path).toBe(200)
  return response.text()
}

async function refused(response: Response, status: number): Promise<Json> {
  expect(response.status, await response.clone().text()).toBe(status)
  return (await response.json() as { error: Json }).error
}

async function count(sql: string, params: readonly unknown[] = []): Promise<number> {
  return (await world.fixture.admin.query<{ count: number }>(`SELECT count(*)::int AS count FROM (${sql}) AS rows`, params)).rows[0]?.count ?? 0
}

describe("export", () => {
  test("live tree: the manifest matches the bytes file by file, the artifact lasts 7 days, content-url is a signed direct download and the audit row is written first", async () => {
    const jobId = await exportJob()
    expect(await job(world, jobId)).toMatchObject({ status: "queued", stage: "space.export", progress: { done: 0, total: 4 } })
    expect(await run(world)).toBe(1)
    const done = await job(world, jobId)
    expect(done).toMatchObject({ status: "succeeded", progress: { done: 4, total: 4 }, result: { files: 4, skipped: 0 } })
    const { bytes, members } = await archiveOf(world, jobId)
    expect(done.result?.archive).toMatchObject({ size_bytes: bytes.byteLength, media_type: "application/x-tar" })
    expect(memberNames(members)).toEqual(["manifest.json", ...ALL.map((path) => `files${path}`)])
    const manifest = JSON.parse(members[0]?.text ?? "") as { format: string; space_id: string; files: { path: string; media_type: string; size_bytes: number }[] }
    expect(manifest).toMatchObject({ format: "mirabase-export/1", space_id: TREE_SPACE })
    expect(manifest.files.map((file) => file.path)).toEqual(ALL)
    expect(manifest.files.every((file) => file.media_type === "text/markdown")).toBe(true)
    for (const [index, path] of ALL.entries()) expect(members[index + 1]?.text).toBe(await rawOf(path))
    // A finished job has its request cleared because it contains paths.
    expect(await count("SELECT 1 FROM tree_jobs WHERE id = $1 AND request IS NULL AND cursor IS NULL", [jobId])).toBe(1)
    expect(await count("SELECT 1 FROM tree_jobs WHERE id = $1 AND artifact_expires_at BETWEEN now() + interval '6 days 23 hours' AND now() + interval '7 days'", [jobId])).toBe(1)

    const signed = await ok<{ url: string; method: string; job_id: string; size_bytes: number; sha256: string; media_type: string }>(
      await send(world, "GET", `/v2/jobs/${jobId}/content-url?expires_in=120`),
    )
    expect(signed).toMatchObject({ method: "GET", job_id: jobId, size_bytes: bytes.byteLength, media_type: "application/x-tar", sha256: done.result?.archive?.sha256 })
    expect(signed.url).toMatch(/^https:\/\/objects\.invalid\/.+\/x\//u)
    expect(await count("SELECT 1 FROM access_events WHERE action = 'export.create' AND resource_id = $1", [jobId])).toBe(1)
    expect(await count("SELECT 1 FROM access_events WHERE action = 'export.download' AND resource_id = $1 AND space_id = $2", [jobId, TREE_SPACE])).toBe(1)
    expect((await send(world, "HEAD", `/v2/jobs/${jobId}/content-url`)).status).toBe(405)
  })
})

describe("export scope", () => {
  test("snapshot: the export has the versions and paths of the snapshot; path exports only the subtree", async () => {
    ok(await send(world, "POST", `${SPACE}/snapshots`, { name: "before" }), 201)
    const before = await rawOf("/team/in.md")
    await world.files.write("/team/in.md", "changed after the snapshot")
    ok(await send(world, "POST", `${SPACE}/tree/operations`, { operations: [{ op: "move", from: "/outside.md", to: "/moved.md" }] }))
    const snapshotJob = await exportJob({ snapshot: "before" })
    const subtreeJob = await exportJob({ path: "/team" })
    expect(await run(world)).toBe(2)
    const atSnapshot = await archiveOf(world, snapshotJob)
    expect(memberNames(atSnapshot.members)).toEqual(["manifest.json", ...ALL.map((path) => `files${path}`)])
    expect(atSnapshot.members[3]?.text).toBe(before)
    expect(JSON.parse(atSnapshot.members[0]?.text ?? "")).toMatchObject({ snapshot_id: expect.stringMatching(/^snp_/u) as string })
    const subtree = await archiveOf(world, subtreeJob)
    expect(memberNames(subtree.members)).toEqual(["manifest.json", "files/team/in.md", "files/team/sub/deep.md"])
    expect(subtree.members[1]?.text).toBe("changed after the snapshot")
  })

  test("read root: carol exports only what is in her root; a path outside it returns the same 404 as a missing one; an unknown snapshot returns 404", async () => {
    const jobId = await exportJob({}, world.carol.token)
    expect(await run(world)).toBe(1)
    expect(memberNames((await archiveOf(world, jobId)).members)).toEqual(["manifest.json", "files/team/in.md", "files/team/sub/deep.md"])
    expect(await job(world, jobId, world.carol.token)).toMatchObject({ result: { files: 2 } })
    expect(await refused(await send(world, "POST", EXPORTS, { path: "/other" }, world.carol.token), 404)).toMatchObject({ code: "not_found", field: "path" })
    expect(await refused(await send(world, "POST", EXPORTS, { path: "/nowhere" }), 404)).toMatchObject({ code: "not_found", field: "path" })
    expect(await refused(await send(world, "POST", EXPORTS, { snapshot: "missing" }), 404)).toMatchObject({ code: "snapshot_not_found" })
    expect(await refused(await send(world, "POST", EXPORTS, { format: "zip" }), 422)).toMatchObject({ code: "validation_error" })
    // Another user's export is invisible: the Agent is neither the requester nor the owner.
    expect((await send(world, "GET", `/v2/jobs/${jobId}`, undefined, world.agent.token)).status).toBe(404)
    expect((await send(world, "GET", `/v2/jobs/${jobId}/content-url`, undefined, world.agent.token)).status).toBe(404)
    // The owner can see it.
    expect((await send(world, "GET", `/v2/jobs/${jobId}/content-url`)).status).toBe(200)
  })

  test("narrowed key: only whether this Space is in its set matters", async () => {
    const elsewhere = await world.fixture.seedKey({ principalId: "principal-alice", allowedSpaceIds: [SPACE_B] })
    const here = await world.fixture.seedKey({ principalId: "principal-alice", allowedSpaceIds: [TREE_SPACE] })
    expect((await send(world, "POST", EXPORTS, {}, elsewhere.token)).status).toBe(404)
    const jobId = await exportJob({}, here.token)
    expect(await run(world)).toBe(1)
    expect(await job(world, jobId, here.token)).toMatchObject({ status: "succeeded", result: { files: 4 } })
    expect((await send(world, "GET", `/v2/jobs/${jobId}`, undefined, elsewhere.token)).status).toBe(404)
    expect((await send(world, "GET", `/v2/jobs/${jobId}/content-url`, undefined, elsewhere.token)).status).toBe(404)
    expect((await send(world, "GET", `/v2/jobs/${jobId}/content-url`, undefined, here.token)).status).toBe(200)
    const source = await uploadArchive(world, "/archives/k.tar", tarOf([{ path: "k.md", body: "k" }]))
    expect((await send(world, "POST", IMPORTS, { source_entry_id: source }, elsewhere.token)).status).toBe(404)
    // A source outside the narrowed set is also 404: a key for Space B cannot see the archive in Space A.
    expect((await send(world, "POST", B_IMPORTS, { source_entry_id: source }, elsewhere.token)).status).toBe(404)
  })

  test("over the limit: creating the job returns 409 export_too_large and creates nothing", async () => {
    const small = world.fixture.appWithEnv({ ...ENV, MIRABASE_DEVELOPER_EXPORT_MAX_BYTES: "5" })
    const response = await small.request(EXPORTS, { method: "POST", headers: keyHeaders(world.admin.token), body: "{}" })
    expect(await refused(response, 409)).toMatchObject({ code: "export_too_large", remediation: { action: "split_request" } })
    expect(await count("SELECT 1 FROM tree_jobs")).toBe(0)
  })

  test("an unfinished job returns 409 artifact_not_ready; a job that is not an export returns 404; Idempotency-Key replays the same job", async () => {
    const headers = { "idempotency-key": "export-1" }
    const jobId = await queued(await send(world, "POST", EXPORTS, {}, world.admin.token, headers))
    expect(await queued(await send(world, "POST", EXPORTS, {}, world.admin.token, headers))).toBe(jobId)
    // No body and `{}` are the same request: the same key replays the same job, and without a key it is another export.
    const bare = await world.app.request(EXPORTS, { method: "POST", headers: { authorization: `Bearer ${world.admin.token}`, "idempotency-key": "export-1" } })
    expect(await queued(bare)).toBe(jobId)
    expect(await refused(await send(world, "GET", `/v2/jobs/${jobId}/content-url`), 409)).toMatchObject({
      code: "artifact_not_ready", remediation: { action: "wait_for_job" },
    })
    expect(await count("SELECT 1 FROM tree_jobs")).toBe(1)
    const source = await uploadArchive(world, "/in/a.tar", tarOf([{ path: "a.md", body: "a" }]))
    const tree = await queued(await send(world, "POST", IMPORTS, { source_entry_id: source }))
    expect(await refused(await send(world, "GET", `/v2/jobs/${tree}/content-url`), 404)).toMatchObject({ code: "not_found" })
  })
})

async function importJob(source: string, body: Json = {}, url = B_IMPORTS, token = world.admin.token): Promise<string> {
  return queued(await send(world, "POST", url, { source_entry_id: source, ...body }, token))
}

/**
 * Puts an export artifact back into Space A as an import source: it is read from the object store and written to a file
 * with `PUT`.
 */
async function exportedArchive(body: Json = {}): Promise<string> {
  const exportId = await exportJob(body)
  expect(await run(world)).toBe(1)
  return uploadArchive(world, "/archives/space.tar", (await archiveOf(world, exportId)).bytes)
}

describe("account closure", () => {
  async function deleteTenant(): Promise<void> {
    await createMirabaseTenantLifecyclePort(world.fixture.engine).deleteTenant({ tenantId: TREE_TENANT })
    await processPendingTenantDeletionCleanupForWorker(world.fixture.engine)
  }

  test("closing the account after a successful export leaves no object in the object store", async () => {
    const jobId = await exportJob()
    expect(await run(world)).toBe(1)
    await archiveOf(world, jobId)
    expect(world.store.objectCount()).toBeGreaterThan(0)
    await deleteTenant()
    expect(world.store.objectCount()).toBe(0)
  })

  test("an export in progress: the multipart upload is aborted and no object is left in the object store", async () => {
    await exportJob()
    await expect(run(world, { afterChunk: () => { throw new Error("worker died") } })).rejects.toThrow("worker died")
    expect(world.store.openServerObjectCount()).toBe(1)
    await deleteTenant()
    expect(world.store.openServerObjectCount()).toBe(0)
    expect(world.store.objectCount()).toBe(0)
  })
})

describe("import source fails midway", () => {
  const ZIPPED = gzipSync(tarOf(Array.from({ length: 40 }, (_, index) => ({ path: `f${String(index)}.md`, body: `body-${String(index)}`.repeat(50) }))))

  /**
   * Replaces the store's read stream with one the test controls: it is pulled only on consumption (`highWaterMark: 0`),
   * delivers chunk by chunk and ends after `chunks` chunks.
   */
  function replaceStream(pull: (controller: ReadableStreamDefaultController<Uint8Array>, turn: number) => void | Promise<void>): void {
    const real = world.store.streamObject.bind(world.store)
    vi.spyOn(world.store, "streamObject").mockImplementation(async (input) => {
      const opened = await real(input)
      await opened.body.cancel()
      let turn = 0
      return {
        ...opened,
        body: new ReadableStream<Uint8Array>({
          async pull(controller) {
            turn += 1
            await pull(controller, turn)
          },
        }, { highWaterMark: 0 }),
      }
    })
  }

  /** Collects the uncaught exceptions that reach the process during this run. */
  async function uncaughtDuring(work: () => Promise<void>): Promise<readonly unknown[]> {
    const seen: unknown[] = []
    const listener = (error: unknown): void => { seen.push(error) }
    process.on("uncaughtException", listener)
    try {
      await work()
      await new Promise((resolve) => setTimeout(resolve, 20))
    } finally {
      process.off("uncaughtException", listener)
    }
    return seen
  }

  test("a gzip source that throws midway: the job fails after its retry limit, the process sees no uncaught exception and nothing is written to the target", async () => {
    const source = await uploadArchive(world, "/in/broken.tar.gz", ZIPPED, "application/gzip")
    const jobId = await importJob(source)
    replaceStream((controller, turn) => {
      if (turn === 1) controller.enqueue(ZIPPED.subarray(0, 32))
      else controller.error(new Error("connection reset"))
    })
    const uncaught = await uncaughtDuring(async () => {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        expect(await run(world)).toBe(1)
        if ((await job(world, jobId)).status === "failed") break
        await makeClaimable(world, jobId)
      }
    })
    expect(uncaught).toEqual([])
    expect(await job(world, jobId)).toMatchObject({ status: "failed", error: { code: "internal_error" } })
    expect(await count("SELECT 1 FROM path_nodes WHERE space_id = $1", [SPACE_B])).toBe(0)
  })

  test("a gzip source over the archive limit: archive_too_large and no uncaught exception", async () => {
    const source = await uploadArchive(world, "/in/big.tar.gz", ZIPPED, "application/gzip")
    const jobId = await importJob(source)
    replaceStream((controller, turn) => {
      if (turn === 1) controller.enqueue(ZIPPED.subarray(0, 32))
      else controller.enqueue(new Uint8Array(1 << 20))
    })
    const engine = world.fixture.engine
    const limited = { ...engine, env: { ...engine.env, MIRABASE_DEVELOPER_IMPORT_MAX_BYTES: String(1 << 16) } }
    const uncaught = await uncaughtDuring(async () => { expect(await runTreeJobs(limited)).toBe(1) })
    expect(uncaught).toEqual([])
    expect(await job(world, jobId)).toMatchObject({ status: "failed", error: { code: "archive_too_large" } })
  })

  test("the lease is renewed during download and decompression: a slow source does not lose the lease", async () => {
    const source = await uploadArchive(world, "/in/slow.tar", tarOf([{ path: "a.md", body: "a" }]))
    const jobId = await importJob(source)
    const tar = tarOf([{ path: "a.md", body: "a" }])
    const remaining: number[] = []
    const real = world.store.streamObject.bind(world.store)
    vi.spyOn(world.store, "streamObject").mockImplementation(async (input) => {
      const opened = await real(input)
      await opened.body.cancel()
      // The lease is about to expire when the executor opens the stream: renewal happens before it pulls bytes.
      await world.fixture.admin.query("UPDATE tree_jobs SET lease_expires_at = now() + interval '3 seconds' WHERE id = $1", [jobId])
      let served = false
      return {
        ...opened,
        body: new ReadableStream<Uint8Array>({
          async pull(controller) {
            const row = await world.fixture.admin.query<{ seconds: number }>(
              "SELECT extract(epoch FROM lease_expires_at - now())::float AS seconds FROM tree_jobs WHERE id = $1", [jobId],
            )
            remaining.push(row.rows[0]?.seconds ?? 0)
            if (served) controller.close()
            else controller.enqueue(tar)
            served = true
          },
        }, { highWaterMark: 0 }),
      }
    })
    expect(await run(world)).toBe(1)
    expect(await job(world, jobId)).toMatchObject({ status: "succeeded" })
    expect(Math.min(...remaining)).toBeGreaterThan(30)
  })
})

describe("import", () => {
  test("export then import into another Space round-trips paths, bytes and media types; gzip does too", async () => {
    await world.files.write("/team/data.json", "{\"a\":1}", { "content-type": "application/json" })
    const source = await exportedArchive()
    const jobId = await importJob(source)
    expect(await job(world, jobId)).toMatchObject({ status: "queued", stage: "space.import" })
    expect(await run(world)).toBe(1)
    expect(await job(world, jobId)).toMatchObject({ status: "succeeded", result: { created: 5, updated: 0, skipped: 0, failed: 0 } })
    for (const path of [...ALL, "/team/data.json"]) {
      expect(await rawOf(path, world.filesB)).toBe(await rawOf(path))
      expect((await world.filesB.head(path)).headers.get("content-type")).toBe((await world.files.head(path)).headers.get("content-type"))
    }
    expect(await count("SELECT 1 FROM path_nodes WHERE space_id = $1 AND name = 'manifest.json'", [SPACE_B])).toBe(0)
    expect(await count("SELECT 1 FROM access_events WHERE action = 'import.create' AND resource_id = $1", [jobId])).toBe(1)
    // The change feed works as usual: one event per file.
    expect(await count("SELECT 1 FROM space_change_events WHERE space_id = $1", [SPACE_B])).toBe(5)

    const tgz = gzipSync(tarOf([{ path: "./notes/a.md", body: "zipped" }]))
    const zipped = await uploadArchive(world, "/archives/b.tar.gz", tgz, "application/gzip")
    const second = await importJob(zipped, { path: "/inbox" })
    expect(await run(world)).toBe(1)
    expect(await job(world, second)).toMatchObject({ status: "succeeded", result: { created: 1 } })
    expect(await rawOf("/inbox/notes/a.md", world.filesB)).toBe("zipped")
    // A plain archive without a manifest infers media types from extensions.
    expect((await world.filesB.head("/inbox/notes/a.md")).headers.get("content-type")).toBe("text/markdown")
  })

  test("on_conflict: the default skip leaves existing files; overwrite writes a new version, and unchanged content creates none", async () => {
    await world.filesB.write("/team/in.md", "already here")
    const source = await exportedArchive()
    const skipped = await importJob(source)
    expect(await run(world)).toBe(1)
    expect(await job(world, skipped)).toMatchObject({ status: "succeeded", result: { created: 3, skipped: 1, updated: 0 } })
    expect(await rawOf("/team/in.md", world.filesB)).toBe("already here")
    const overwrite = await importJob(source, { on_conflict: "overwrite" })
    expect(await run(world)).toBe(1)
    expect(await job(world, overwrite)).toMatchObject({ status: "succeeded", result: { created: 0, updated: 1, skipped: 3 } })
    expect(await rawOf("/team/in.md", world.filesB)).toBe(await rawOf("/team/in.md"))
  })

  test("a failed member reports only its index and error code, does not stop the job, and its path is not stored in the job table", async () => {
    const big = new Uint8Array(16 * 1024 * 1024 + 1)
    const bytes = Buffer.concat([
      tarOf([{ path: "ok.md", body: "fine" }]).subarray(0, -1024),
      rawTarHeader("secret-link", "2", 0),
      rawTarHeader(".mirabase/memory/x.md", "0", 1), new TextEncoder().encode("x"), tarPadding(1),
      rawTarHeader("../escape.md", "0", 1), new TextEncoder().encode("y"), tarPadding(1),
      rawTarHeader("huge.bin", "0", big.byteLength), big, tarPadding(big.byteLength),
      rawTarHeader("dir/", "5", 0),
      rawTarHeader("dir/later.md", "0", 4), new TextEncoder().encode("late"), tarPadding(4),
      TAR_END,
    ])
    const source = await uploadLargeArchive(world, "/archives/mixed.tar", bytes)
    const jobId = await importJob(source)
    expect(await run(world)).toBe(1)
    const done = await job(world, jobId)
    expect(done).toMatchObject({ status: "succeeded", result: { created: 2, failed: 4 } })
    expect(done.result?.failures).toEqual([
      { index: 1, code: "unsupported_member" },
      { index: 2, code: "reserved_path" },
      { index: 3, code: "invalid_path" },
      { index: 4, code: "payload_too_large" },
    ])
    expect(await rawOf("/dir/later.md", world.filesB)).toBe("late")
    // A member rolled back to its savepoint leaves no event: only the two written files have one each.
    expect(await count("SELECT 1 FROM space_change_events WHERE space_id = $1", [SPACE_B])).toBe(2)
    const stored = JSON.stringify((await world.fixture.admin.query("SELECT * FROM tree_jobs WHERE id = $1", [jobId])).rows)
    for (const name of ["secret-link", "escape", "huge.bin", "ok.md", "later"]) expect(stored).not.toContain(name)
  })

  test("job creation checks: not a tar 422, over the limit 413, invisible source 404, target outside the write root 403", async () => {
    const markdown = await entryIdOf(world, "/outside.md")
    expect(await refused(await send(world, "POST", B_IMPORTS, { source_entry_id: markdown }), 422)).toMatchObject({
      code: "unsupported_archive", remediation: { action: "use_tar_archive" },
    })
    const source = await uploadArchive(world, "/archives/a.tar", tarOf([{ path: "a.md", body: "a" }]))
    const small = world.fixture.appWithEnv({ ...ENV, MIRABASE_DEVELOPER_IMPORT_MAX_BYTES: "100" })
    const tooBig = await small.request(B_IMPORTS, { method: "POST", headers: keyHeaders(world.admin.token), body: JSON.stringify({ source_entry_id: source }) })
    expect(await refused(tooBig, 413)).toMatchObject({ code: "archive_too_large", remediation: { action: "split_archive" } })
    // Carol cannot see /archives (her read root is /team), so the source does not exist for her; importing to / is
    // outside her write root.
    expect(await refused(await send(world, "POST", IMPORTS, { source_entry_id: source, path: "/team" }, world.carol.token), 404)).toMatchObject({ code: "not_found" })
    const inside = await uploadArchive(world, "/team/a.tar", tarOf([{ path: "a.md", body: "a" }]))
    expect(await refused(await send(world, "POST", IMPORTS, { source_entry_id: inside }, world.carol.token), 403)).toMatchObject({ code: "outside_write_root" })
    const jobId = await queued(await send(world, "POST", IMPORTS, { source_entry_id: inside, path: "/team/in" }, world.carol.token))
    expect(await run(world)).toBe(1)
    expect(await job(world, jobId, world.carol.token)).toMatchObject({ status: "succeeded", result: { created: 1 } })
    expect(await rawOf("/team/in/a.md")).toBe("a")
    expect(await count("SELECT 1 FROM tree_jobs")).toBe(1)
  })

  test("a tar name with non-tar bytes: the job fails with unsupported_archive", async () => {
    const source = await uploadArchive(world, "/archives/fake.tar", new TextEncoder().encode("not an archive at all ".repeat(40)))
    const jobId = await importJob(source)
    expect(await run(world)).toBe(1)
    expect(await job(world, jobId)).toMatchObject({ status: "failed", error: { code: "unsupported_archive" } })
  })

  test("a proposal-mode Agent overwriting another member's file gets proposal_required for that member; import does not create proposals", async () => {
    await setMember(world, "principal-editor", { role: "editor", write_mode: "proposal", read_root: "/team" })
    const source = await uploadArchive(world, "/team/agent.tar", tarOf([{ path: "in.md", body: "agent text" }, { path: "new.md", body: "new" }]))
    const jobId = await queued(await send(world, "POST", IMPORTS, { source_entry_id: source, path: "/team", on_conflict: "overwrite" }, world.agent.token))
    expect(await run(world)).toBe(1)
    const done = await job(world, jobId, world.agent.token)
    expect(done).toMatchObject({ status: "succeeded", result: { created: 1, failed: 1, failures: [{ index: 0, code: "proposal_required" }] } })
    expect(await count("SELECT 1 FROM change_proposals")).toBe(0)
  })

  test("an exhausted quota stops the job: the current chunk is not written at all", async () => {
    // The quota is set here: the open build has no stored quota by default.
    const quota = 10 * 1024 ** 3
    const limited = { ...world.fixture.engine, env: { ...world.fixture.engine.env, MIRABASE_DEVELOPER_SPACE_STORAGE_BYTES: String(quota) } }
    await world.fixture.admin.query(
      `INSERT INTO api_usage_counters (tenant, space_id, metric, window_start, used) VALUES ($1, $2, 'storage_bytes', 'epoch', $3)
       ON CONFLICT (tenant, space_id, metric, window_start) DO UPDATE SET used = EXCLUDED.used`,
      [TREE_TENANT, SPACE_B, quota - 3],
    )
    const source = await uploadArchive(world, "/archives/q.tar", tarOf([{ path: "a.md", body: "a" }, { path: "b.md", body: "bbbbbbbb" }]))
    const jobId = await importJob(source)
    expect(await runTreeJobs(limited)).toBe(1)
    expect(await job(world, jobId)).toMatchObject({ status: "failed", error: { code: "quota_exceeded" } })
    expect(await count("SELECT 1 FROM path_nodes WHERE space_id = $1", [SPACE_B])).toBe(0)
  })
})

/** `total` small files. A chunk holds 200 members, so 250 files are two chunks. */
function manyFiles(total: number): Uint8Array {
  return tarOf(Array.from({ length: total }, (_unused, index) => ({ path: `bulk/f${String(index).padStart(3, "0")}.md`, body: `file ${String(index)}` })))
}

class SimulatedCrash extends Error {
  override readonly name = "SimulatedCrash"
}

describe("chunks, crashes and revocation", () => {
  test("an import that crashes after the first chunk has its checkpoint at 200 and resumes there after the lease expires, with the same result as one run", async () => {
    const source = await uploadArchive(world, "/archives/bulk.tar", manyFiles(250))
    const jobId = await importJob(source)
    await expect(run(world, { afterChunk: ({ chunk }) => { if (chunk === 1) throw new SimulatedCrash("crash") } })).rejects.toBeInstanceOf(SimulatedCrash)
    expect(await job(world, jobId)).toMatchObject({ status: "running", progress: { done: 200 }, result: { created: 200 } })
    expect(await run(world)).toBe(0)
    await makeClaimable(world, jobId)
    expect(await run(world)).toBe(1)
    expect(await job(world, jobId)).toMatchObject({ status: "succeeded", result: { created: 250, skipped: 0, failed: 0 } })
    expect(await count("SELECT 1 FROM path_nodes WHERE space_id = $1 AND kind = 'file'", [SPACE_B])).toBe(250)
    // Each file has exactly one version: no chunk ran twice.
    expect(await count(`SELECT 1 FROM versions AS v JOIN entries AS e ON e.id = v.entry_id WHERE e.collection_id = $1`, [SPACE_B])).toBe(250)
  })

  test("a key revoked during import: the next chunk gets 401 and imported files stay", async () => {
    const key = await world.fixture.seedKey({ principalId: "principal-alice" })
    const source = await uploadArchive(world, "/archives/bulk.tar", manyFiles(250))
    const jobId = await importJob(source, {}, B_IMPORTS, key.token)
    expect(await run(world, {
      afterChunk: async ({ chunk }) => {
        if (chunk === 1) await world.fixture.admin.query("UPDATE api_keys SET revoked_at = now() WHERE id = $1", [key.id])
      },
    })).toBe(1)
    expect(await job(world, jobId)).toMatchObject({ status: "failed", error: { code: "unauthorized" }, result: { created: 200 } })
    expect(await count("SELECT 1 FROM path_nodes WHERE space_id = $1 AND kind = 'file'", [SPACE_B])).toBe(200)
  })

  test("an export that crashes after opening the upload: the next claim aborts the old multipart upload and streams again from the start", async () => {
    const jobId = await exportJob()
    await expect(run(world, { afterChunk: ({ chunk }) => { if (chunk === 1) throw new SimulatedCrash("crash") } })).rejects.toBeInstanceOf(SimulatedCrash)
    expect(world.store.openServerObjectCount()).toBe(1)
    expect(await count("SELECT 1 FROM tree_jobs WHERE id = $1 AND status = 'running' AND cursor LIKE '%upload%'", [jobId])).toBe(1)
    await makeClaimable(world, jobId)
    expect(await run(world)).toBe(1)
    expect(world.store.openServerObjectCount()).toBe(0)
    expect(await job(world, jobId)).toMatchObject({ status: "succeeded", result: { files: 4 } })
    expect(memberNames((await archiveOf(world, jobId)).members)).toHaveLength(5)
  })

  test("a key revoked during export: the next chunk gets 401, the upload is aborted at once, and the failed job keeps the upload id for the retention sweep", async () => {
    const key = await world.fixture.seedKey({ principalId: "principal-alice" })
    const jobId = await exportJob({}, key.token)
    expect(await run(world, {
      afterChunk: async ({ chunk }) => {
        if (chunk === 1) await world.fixture.admin.query("UPDATE api_keys SET revoked_at = now() WHERE id = $1", [key.id])
      },
    })).toBe(1)
    expect(await job(world, jobId)).toMatchObject({ status: "failed", error: { code: "unauthorized" } })
    expect(world.store.openServerObjectCount()).toBe(0)
    expect(await count("SELECT 1 FROM tree_jobs WHERE id = $1 AND cursor IS NOT NULL AND request IS NULL", [jobId])).toBe(1)
    expect(await sweepExportArtifacts(world.fixture.engine.db, world.fixture.engine.objects)).toBe(1)
    expect(await count("SELECT 1 FROM tree_jobs WHERE id = $1 AND cursor IS NULL", [jobId])).toBe(1)
  })
})

describe("retention and invalidation", () => {
  test("an expired artifact: download returns 410; retention deletes the object, then clears the columns, and deletes the row after 7 days", async () => {
    const jobId = await exportJob()
    expect(await run(world)).toBe(1)
    const ref = (await world.fixture.admin.query<{ artifact_object_ref: string }>("SELECT artifact_object_ref FROM tree_jobs WHERE id = $1", [jobId])).rows[0]?.artifact_object_ref ?? ""
    expect(world.store.hasObject(ref)).toBe(true)
    await world.fixture.admin.query("UPDATE tree_jobs SET artifact_expires_at = now() - interval '1 second' WHERE id = $1", [jobId])
    expect(await refused(await send(world, "GET", `/v2/jobs/${jobId}/content-url`), 410)).toMatchObject({
      code: "artifact_expired", remediation: { action: "start_new_export" },
    })
    // The row is not 7 days old and the artifact still exists: the job row is not deleted.
    await world.fixture.admin.query("UPDATE tree_jobs SET finished_at = now() - interval '8 days' WHERE id = $1", [jobId])
    expect(await sweepFinishedTreeJobs(world.fixture.engine.db)).toBe(0)
    expect(await sweepExportArtifacts(world.fixture.engine.db, world.fixture.engine.objects)).toBe(1)
    expect(world.store.hasObject(ref)).toBe(false)
    expect(await count("SELECT 1 FROM tree_jobs WHERE id = $1 AND artifact_object_ref IS NULL", [jobId])).toBe(1)
    expect((await job(world, jobId)).result?.archive).toBeUndefined()
    expect(await sweepFinishedTreeJobs(world.fixture.engine.db)).toBe(1)
    expect(await count("SELECT 1 FROM tree_jobs")).toBe(0)
  })

  test("purging a file: a finished export returns 410, an in-flight export fails with export_invalidated and its object is deleted; exports of other Spaces are unaffected", async () => {
    await world.filesB.write("/b.md", "b")
    const finished = await exportJob()
    const other = await queued(await send(world, "POST", `/v2/spaces/${SPACE_B}/exports`, {}))
    expect(await run(world)).toBe(2)
    const inFlight = await exportJob()
    const purged = await entryIdOf(world, "/outside.md")
    expect(await run(world, {
      afterChunk: async ({ chunk, kind }) => {
        if (kind !== "export" || chunk !== 1) return
        ok(await send(world, "POST", `/v2/entries/${purged}/purge`, {}), 202)
        await processUntilIdle(world.fixture.engine)
      },
    })).toBe(1)
    expect(await refused(await send(world, "GET", `/v2/jobs/${finished}/content-url`), 410)).toMatchObject({ code: "artifact_expired" })
    expect(await job(world, inFlight)).toMatchObject({ status: "failed", error: { code: "export_invalidated" } })
    expect(world.store.openServerObjectCount()).toBe(0)
    expect((await send(world, "GET", `/v2/jobs/${other}/content-url`)).status).toBe(200)
    // A new export after invalidation works and omits the purged file.
    const again = await exportJob()
    expect(await run(world)).toBe(1)
    expect(memberNames((await archiveOf(world, again)).members)).not.toContain("files/outside.md")
  })

  test("purge leaves an export that has not started: when it runs the manifest no longer has the file", async () => {
    const waiting = await exportJob()
    const purged = await entryIdOf(world, "/outside.md")
    ok(await send(world, "POST", `/v2/entries/${purged}/purge`, {}), 202)
    await processUntilIdle(world.fixture.engine)
    expect(await job(world, waiting)).toMatchObject({ status: "queued" })
    expect(await run(world)).toBe(1)
    expect(await job(world, waiting)).toMatchObject({ status: "succeeded" })
    expect(memberNames((await archiveOf(world, waiting)).members)).not.toContain("files/outside.md")
  })

  test("narrowing a member's read root: the member's finished exports return 410 and in-flight ones fail; widening invalidates nothing; exports of the owner and others are unaffected", async () => {
    const carol = world.carol.token
    await setMember(world, "principal-carol", { role: "editor", read_root: null })
    const wide = await exportJob({}, carol)
    const owners = await exportJob()
    expect(await run(world)).toBe(2)
    expect(memberNames((await archiveOf(world, wide)).members)).toContain("files/outside.md")
    expect((await send(world, "GET", `/v2/jobs/${wide}/content-url`, undefined, carol)).status).toBe(200)

    await setMember(world, "principal-carol", { role: "viewer", read_root: "/team" })
    expect(await refused(await send(world, "GET", `/v2/jobs/${wide}/content-url`, undefined, carol), 410)).toMatchObject({ code: "artifact_expired" })
    expect((await send(world, "GET", `/v2/jobs/${owners}/content-url`)).status).toBe(200)

    // The in-flight export: the root is narrowed (changed) midway and the export fails at the end.
    await setMember(world, "principal-carol", { role: "editor", read_root: "/team" })
    const inFlight = await exportJob({}, carol)
    expect(await run(world, {
      afterChunk: async ({ chunk, kind }) => {
        if (kind !== "export" || chunk !== 1) return
        await setMember(world, "principal-carol", { role: "editor", read_root: "/team/sub" })
      },
    })).toBe(1)
    expect(await job(world, inFlight, carol)).toMatchObject({ status: "failed", error: { code: "export_invalidated" } })

    // Widening (clearing the root) and a role-only change do not invalidate.
    const narrow = await exportJob({}, carol)
    expect(await run(world)).toBe(1)
    await setMember(world, "principal-carol", { role: "editor", read_root: "/team/sub" })
    await setMember(world, "principal-carol", { role: "editor", read_root: null })
    expect((await send(world, "GET", `/v2/jobs/${narrow}/content-url`, undefined, carol)).status).toBe(200)
  })
})
