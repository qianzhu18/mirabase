import { createHash } from "node:crypto"

import { afterEach, describe, expect, test, vi } from "vitest"

import { createMemoryObjectStore, type MemoryObjectStore } from "../object-store/index.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV, fileClient, fileUrl, FILES, type FileClient, type Json } from "./file-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"
import { failureOf, ok } from "./write-root-test-support.js"

// `content-url`: real routes, a real key and a real database; the bucket is in memory and signs fake URLs on the
// reserved `.invalid` host.

const BODY = "# 计划\n\n周五发布。\n"
const MEMBERS = `/v2/spaces/${TREE_SPACE}/members`

let fixture: ApiKeyFixture
let app: ApiKeyFixture["app"]
let admin: SeededApiKey
let files: FileClient
let store: MemoryObjectStore

async function open(origin: "object" | "l0" = "object"): Promise<void> {
  store = createMemoryObjectStore()
  fixture = await createApiKeyFixture({
    objectStore: store, engineEnv: FILE_ENV, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
    ...(origin === "object" ? { captureOriginStore: "object" as const } : {}),
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  admin = await fixture.seedKey({ principalId: "principal-alice" })
  app = fixture.appWithEnv(FILE_ENV)
  files = fileClient(app, () => admin.token)
}

afterEach(async () => {
  vi.restoreAllMocks()
  await fixture.close()
})

function get(path: string, token = admin.token, method = "GET"): Promise<Response> {
  return Promise.resolve(app.request(path, { method, headers: keyHeaders(token) }))
}

function send(method: string, path: string, body: unknown, token = admin.token, headers: Readonly<Record<string, string>> = {}): Promise<Response> {
  return Promise.resolve(app.request(path, { method, headers: keyHeaders(token, headers), body: JSON.stringify(body) }))
}

type ContentUrl = {
  readonly url: string
  readonly method: string
  readonly expires_at: string
  readonly entry_id: string
  readonly version_id: string
  readonly size_bytes: number
  readonly media_type: string
  readonly sha256?: string
}

const byPath = (path: string, query = ""): string => fileUrl(path, query, `${FILES}/content-url`)

async function contentUrlEvents(): Promise<readonly Json[]> {
  return (await fixture.admin.query<Json>(
    "SELECT resource_kind, resource_id, version_id, space_id, key_id, outcome FROM access_events WHERE action = 'version.content_url' ORDER BY created_at",
  )).rows
}

describe("signing", () => {
  test("by id and by path give the same response: fake URL shape, expiry, size, media type and digest; the URL contains no file name", async () => {
    await open()
    const written = await files.write("/docs/plan.md", BODY)
    const before = Date.now()
    const response = await get(`/v2/entries/${written.entry.id}/content-url`)
    expect(response.headers.get("cache-control")).toBe("private, no-store")
    const signed = await ok<ContentUrl>(response)
    const after = Date.now()
    expect(signed).toMatchObject({
      method: "GET", entry_id: written.entry.id, version_id: written.version_id,
      size_bytes: Buffer.byteLength(BODY), media_type: "text/markdown",
      sha256: createHash("sha256").update(BODY).digest("hex"),
    })
    const url = new URL(signed.url)
    expect(url.hostname).toBe("objects.invalid")
    expect(url.searchParams.get("response-content-disposition")).toBe("attachment")
    expect(signed.url).not.toContain("plan")
    expect(signed.url).not.toContain("docs")
    // 60 s by default a signed URL cannot be revoked, so the default keeps the window after
    // a revocation short. Before this it was 300 s.
    const expiresAt = Date.parse(signed.expires_at)
    expect(expiresAt).toBeGreaterThanOrEqual(before + 60_000 - 1_000)
    expect(expiresAt).toBeLessThanOrEqual(after + 60_000 + 1_000)

    // A caller can still ask for up to 300 s.
    const longBefore = Date.now()
    const long = await ok<ContentUrl>(await get(byPath("/docs/plan.md", "&expires_in=300")))
    expect(long).toMatchObject({ entry_id: written.entry.id, version_id: written.version_id, size_bytes: signed.size_bytes })
    expect(Date.parse(long.expires_at)).toBeGreaterThanOrEqual(longBefore + 300_000 - 1_000)
    expect(Date.parse(long.expires_at) - Date.now()).toBeLessThanOrEqual(300_000)
    expect(await contentUrlEvents()).toEqual([
      expect.objectContaining({ resource_kind: "version", resource_id: written.entry.id, version_id: written.version_id, space_id: TREE_SPACE, key_id: admin.id, outcome: "allowed" }),
      expect.objectContaining({ version_id: written.version_id }),
    ])
  })

  test("signing by version: an old version's URL points to the old bytes", async () => {
    await open()
    const first = await files.write("/v.md", "first\n")
    const second = await files.write("/v.md", "second version\n")
    const old = await ok<ContentUrl>(await get(byPath("/v.md", `&version=${first.version_id}`)))
    const latest = await ok<ContentUrl>(await get(byPath("/v.md")))
    expect([old.version_id, old.size_bytes]).toEqual([first.version_id, 6])
    expect([latest.version_id, latest.size_bytes]).toEqual([second.version_id, 15])
    expect(old.url).not.toBe(latest.url)
  })

  test("expires_in accepts only integers from 60 to 300; unknown parameters and branch are 422; HEAD is 405", async () => {
    await open()
    const written = await files.write("/a.md", BODY)
    for (const value of ["59", "301", "abc", "120.5", ""]) {
      expect(await failureOf(await get(`/v2/entries/${written.entry.id}/content-url?expires_in=${value}`)), value)
        .toMatchObject({ status: 422, field: "expires_in" })
    }
    expect(await failureOf(await get(`/v2/entries/${written.entry.id}/content-url?view=raw`))).toMatchObject({ status: 422, field: "view" })
    expect(await failureOf(await get(byPath("/a.md", "&branch=main")))).toMatchObject({ status: 422, field: "branch" })
    expect((await get(`/v2/entries/${written.entry.id}/content-url`, admin.token, "HEAD")).status).toBe(405)
    expect(await contentUrlEvents()).toEqual([])
  })

  test("a nonexistent path and an invisible version get the same 404", async () => {
    await open()
    const written = await files.write("/a.md", BODY)
    expect(await failureOf(await get(byPath("/missing.md")))).toMatchObject({ status: 404 })
    expect(await failureOf(await get(`/v2/entries/${written.entry.id}/content-url?version=ver_missing`))).toMatchObject({ status: 404, field: "version" })
  })

  test("a URL entry has no original bytes: 422 view_not_available, the same as view=raw", async () => {
    await open()
    const receipt = await ok<{ entry_id: string }>(await send("POST", `/v2/spaces/${TREE_SPACE}/ingest`, { kind: "url", url: "https://example.com/a" }), 202)
    expect(await failureOf(await get(`/v2/entries/${receipt.entry_id}/content-url`))).toMatchObject({ status: 422, code: "view_not_available" })
  })

  test("a key narrowed to another Space gets 404 by id and by path, with no signature and no audit row", async () => {
    await open()
    const written = await files.write("/a.md", BODY)
    const bound = await fixture.seedKey({ principalId: "principal-alice", allowedSpaceIds: ["col-elsewhere"] })
    expect((await failureOf(await get(`/v2/entries/${written.entry.id}/content-url`, bound.token))).status).toBe(404)
    expect((await failureOf(await get(byPath("/a.md"), bound.token))).status).toBe(404)
    expect(await contentUrlEvents()).toEqual([])
  })
})

describe("originals in L0", () => {
  test("a small text original stays local: 409 content_url_unavailable, pointing to the content endpoint", async () => {
    await open("l0")
    const written = await files.write("/small.md", BODY)
    expect(await failureOf(await get(`/v2/entries/${written.entry.id}/content-url`))).toMatchObject({
      status: 409, code: "content_url_unavailable", action: "use_content_endpoint",
    })
    expect(await contentUrlEvents()).toEqual([])
    // Control: view=raw still reads the same original.
    expect(await (await files.get("/small.md")).text()).toBe(BODY)
  })
})

describe("held versions", () => {
  test("a version written by a proposal is visible only to its author and the owner; another editor gets 404", async () => {
    await open()
    await files.write("/shared.md", BODY)
    await fixture.admin.query(
      "UPDATE principals SET roles = ARRAY['agent'], capabilities = ARRAY['knowledge:read', 'knowledge:write'] WHERE id = 'principal-agent'",
    )
    await ok(await send("PUT", `${MEMBERS}/principal-agent`, { role: "editor" }))
    await ok(await send("PUT", `${MEMBERS}/principal-carol`, { role: "editor" }))
    const agent = await fixture.seedKey({ principalId: "principal-agent", capabilities: ["knowledge:read", "knowledge:write"] })
    const carol = await fixture.seedKey({ principalId: "principal-carol" })
    const receipt = await ok<{ proposed_version_id: string }>(
      await files.put("/shared.md", "proposed\n", { prefer: "handling=proposal" }, agent.token), 202,
    )
    const url = byPath("/shared.md", `&version=${receipt.proposed_version_id}`)
    expect((await ok<ContentUrl>(await get(url))).version_id).toBe(receipt.proposed_version_id)
    expect((await ok<ContentUrl>(await get(url, agent.token))).size_bytes).toBe(9)
    expect(await failureOf(await get(url, carol.token))).toMatchObject({ status: 404 })
    // Control: carol can read the latest version of this file.
    expect((await get(byPath("/shared.md"), carol.token)).status).toBe(200)
  })
})

describe("audit before signing", () => {
  test("the audit row is already stored when the URL is signed", async () => {
    await open()
    const written = await files.write("/a.md", BODY)
    const seen: number[] = []
    const original = store.presignDownload.bind(store)
    vi.spyOn(store, "presignDownload").mockImplementation(async (input) => {
      seen.push((await contentUrlEvents()).length)
      return original(input)
    })
    await ok(await get(`/v2/entries/${written.entry.id}/content-url`))
    expect(seen).toEqual([1])
  })

  test("when the audit write fails the response is 500 with no signature and no URL", async () => {
    await open()
    const written = await files.write("/a.md", BODY)
    const signing = vi.spyOn(store, "presignDownload")
    await fixture.engine.db.exec(`CREATE FUNCTION content_url_audit_refused() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.action = 'version.content_url' THEN RAISE EXCEPTION 'audit write refused'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER content_url_audit_refused BEFORE INSERT ON access_events
        FOR EACH ROW EXECUTE FUNCTION content_url_audit_refused();`)
    const response = await get(`/v2/entries/${written.entry.id}/content-url`)
    expect(response.status).toBe(500)
    const text = await response.text()
    expect(text).not.toContain("objects.invalid")
    expect(JSON.parse(text)).toMatchObject({ error: { code: "internal_error" } })
    expect(signing).not.toHaveBeenCalled()
    // Control: other read events stay best-effort, and reading the original is unaffected.
    expect((await files.get("/a.md")).status).toBe(200)
  })
})
