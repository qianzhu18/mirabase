import { afterAll, beforeAll, expect, test } from "vitest"

import { readEntryPaths, readNodePaths } from "../paths/resolve.js"
import { entryIdOf, openReadWorld, type ReadWorld } from "./read-root-test-support.js"

// `readEntryPaths` and `readNodePaths` build a path from the ancestors' names. Since 2026-11-26 each ancestor is read by
// primary key (`NODE_PATH_SQL` in `paths/resolve.ts`) instead of joining the ancestor ids with every node of the
// tenant. This pins that the text is the one the join produced, for files at the root, nested files and directories.

const TENANT = "tenant-acme"

/** The statement as it was before the change, for every node of the tenant. */
const JOINED_PATHS_SQL = `SELECT n.id, n.entry_id,
       '/' || array_to_string(ARRAY(
         SELECT ancestor.name
           FROM unnest(n.ancestor_ids) WITH ORDINALITY AS step(id, position)
           JOIN path_nodes AS ancestor ON ancestor.tenant = n.tenant AND ancestor.id = step.id
          ORDER BY step.position
       ) || n.name, '/') AS path
  FROM path_nodes AS n WHERE n.tenant = $1`

let world: ReadWorld

beforeAll(async () => {
  world = await openReadWorld()
  await world.files.write("/a/b/c/d/e/deepest.md", "five levels down")
  await world.files.write("/目录/子 目录/笔记.md", "non-ASCII names and a space")
  await world.files.write("/top.md", "at the root")
}, 120_000)
afterAll(async () => { await world.fixture.close() })

test("paths read by key equal the paths the ancestor join produced, for every node", async () => {
  const joined = (await world.fixture.admin.query<{ readonly id: string; readonly entry_id: string | null; readonly path: string }>(JOINED_PATHS_SQL, [TENANT])).rows
  expect(joined.length).toBeGreaterThanOrEqual(12)
  expect(joined.map((row) => row.path)).toEqual(expect.arrayContaining(["/a/b/c/d/e/deepest.md", "/a/b/c/d", "/目录/子 目录/笔记.md", "/top.md", "/team/sub/deep.md"]))

  const nodes = await readNodePaths(world.fixture.engine.db, TENANT, joined.map((row) => row.id))
  expect(Object.fromEntries(nodes)).toEqual(Object.fromEntries(joined.map((row) => [row.id, row.path])))

  const files = joined.filter((row) => row.entry_id !== null)
  const entries = await readEntryPaths(world.fixture.engine.db, TENANT, files.map((row) => row.entry_id as string))
  expect(Object.fromEntries([...entries].map(([id, entry]) => [id, entry.path]))).toEqual(Object.fromEntries(files.map((row) => [row.entry_id, row.path])))
  expect(entries.get(await entryIdOf(world, "/a/b/c/d/e/deepest.md"))).toEqual({ path: "/a/b/c/d/e/deepest.md", underSystemRoot: false })
})

test("task records are recognized by key at any depth, by layout and memory_exclude, and only when asked for", async () => {
  const RECORD = "/a/.Mirabase/Tasks/2026-12/task_0123456789abcdef01234567.md"
  // Same directories by key: their names are those the first write created.
  const KEPT = "/a/.Mirabase/Tasks/2026-12/task_89abcdef0123456789abcdef.md"
  const MOVED = "/a/.Mirabase/Tasks/2026-12/notes.md"
  for (const path of [RECORD, KEPT, MOVED]) await world.files.write(path, "below a task directory")
  await world.files.write("/a/tasks/plain.md", "not a task directory")
  const db = world.fixture.engine.db
  const [record, kept, moved, plain] = await Promise.all([RECORD, KEPT, MOVED, "/a/tasks/plain.md"].map((path) => entryIdOf(world, path)))
  // A record is written excluded from distillation; a file of another name keeps whatever it has.
  await world.fixture.admin.query("UPDATE entries SET memory_exclude = TRUE WHERE id = ANY($1::text[])", [[record, moved]])
  const asked = await readEntryPaths(db, TENANT, [record!, kept!, moved!, plain!], { taskDirectories: true })
  expect(asked.get(record!)).toEqual({ path: RECORD, underSystemRoot: false, taskRecord: true })
  // The layout without the exclusion (the writer said `memory_exclude=false`), and the exclusion without the layout.
  expect(asked.get(kept!)).toEqual({ path: KEPT, underSystemRoot: false })
  expect(asked.get(moved!)).toEqual({ path: MOVED, underSystemRoot: false })
  expect(asked.get(plain!)).toEqual({ path: "/a/tasks/plain.md", underSystemRoot: false })
  expect((await readEntryPaths(db, TENANT, [record!])).get(record!)).toEqual({ path: RECORD, underSystemRoot: false })
})
