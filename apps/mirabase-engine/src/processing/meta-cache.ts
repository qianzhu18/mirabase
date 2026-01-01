// A small key-value cache of model outputs in the `meta` table, keyed by a fingerprint of the input. Used by
// distillation and consolidation to avoid paying twice for the same call.
import type { Engine } from "../engine.js"

// --- data access ----------------------------------------------------------

export async function readCache(engine: Engine, key: string): Promise<string | undefined> {
  const result = await engine.db.query<{ value: string }>("SELECT value FROM meta WHERE key = $1", [key])
  return result.rows[0]?.value
}

export async function writeCache(engine: Engine, key: string, value: string): Promise<void> {
  await engine.db.query(
    "INSERT INTO meta (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = $2",
    [key, value],
  )
}

export async function dropCache(engine: Engine, key: string): Promise<void> {
  await engine.db.query("DELETE FROM meta WHERE key = $1", [key])
}

// Fetches the whole prefix at once. Looking keys up one by one would add a database round trip before every model call
// and stagger concurrent calls; a batch gives the caller an in-memory lookup.
export async function readCachePrefix(
  engine: Engine,
  prefix: string,
): Promise<ReadonlyMap<string, string>> {
  const result = await engine.db.query<{ readonly key: string; readonly value: string }>(
    "SELECT key, value FROM meta WHERE strpos(key, $1) = 1",
    [prefix],
  )
  return new Map(result.rows.map((row) => [row.key, row.value]))
}

// Prefix deletion uses `strpos`, not `LIKE`: the prefix embeds a collection id in which `%` and `_` are legal
// characters, and a wrong `LIKE` escape would delete other keys.
export async function dropCachePrefix(engine: Engine, prefix: string): Promise<void> {
  await engine.db.query("DELETE FROM meta WHERE strpos(key, $1) = 1", [prefix])
}
