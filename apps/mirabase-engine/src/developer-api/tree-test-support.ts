import { sealWriteActor } from "../authority/write-authority.js"
import { withEngineTenant } from "../engine.js"
import { beginEntryWriteAuthority } from "../entries/entry-write-authority.js"
import type { EntryRow } from "../entries/entry-state.js"
import { parsePath } from "../paths/normalize.js"
import { linkFile, openPathWriter } from "../paths/store.js"
import type { Engine } from "../engine.js"
import { cloudHeaders } from "../cloud-api/test-fixture.js"
import type { ApiKeyFixture } from "./api-key-test-support.js"

export const TREE_TENANT = "tenant-acme"
export const TREE_SPACE = "col-default-alice"
export const TREE_ENV = { MIRABASE_DEVELOPER_API: "on", MIRABASE_API_KEY: "tree-ops-key" } as const

let serial = 0

/** Links an Entry to a path through the real write authority and store instead of inserting nodes directly. */
export async function linkEntry(engine: Engine, path: string, entryId: string, spaceId = TREE_SPACE): Promise<void> {
  const scoped = withEngineTenant(engine, TREE_TENANT)
  await scoped.db.transaction(async (tx) => {
    const actor = sealWriteActor({ tenantId: TREE_TENANT, principalId: "principal-alice" })
    const policy = await beginEntryWriteAuthority(tx, scoped, actor, "write")
    const writer = await openPathWriter(policy, spaceId)
    const entry = (await tx.query<EntryRow>("SELECT * FROM entries WHERE id = $1", [entryId])).rows[0]
    if (entry === undefined) throw new Error("entry fixture is missing")
    await linkFile(writer, parsePath(path), entry, "path")
  })
}

/** Creates an Entry. When `headers` are those of a key, the Entry's `owner_actor` is that principal. */
export async function createEntry(
  fixture: ApiKeyFixture,
  spaceId = TREE_SPACE,
  headers: Readonly<Record<string, string>> = cloudHeaders("alice"),
): Promise<string> {
  serial += 1
  const response = await fixture.app.request("/v1/entries", {
    method: "POST",
    headers,
    body: JSON.stringify({
      operation: "create", space_id: spaceId, tier: "knowledge", source_type: "note",
      title: `Tree ${String(serial)}`, content: `Tree body ${String(serial)}`, idempotency_key: `tree-entry-${String(serial)}`,
    }),
  })
  if (response.status !== 202) throw new Error(await response.text())
  const body = await response.json() as { readonly entry_id: string }
  return body.entry_id
}

export async function createFile(fixture: ApiKeyFixture, path: string, spaceId = TREE_SPACE): Promise<string> {
  const entryId = await createEntry(fixture, spaceId)
  await linkEntry(fixture.engine, path, entryId, spaceId)
  return entryId
}
