// After review: merge the branch into main (all paths or none), or discard it.
//
//   node merge.ts <branch-id> [--discard]
import { randomUUID } from "node:crypto";

import { exampleSpace } from "./space.ts";

/** Merges the branch and returns the new main version of each path. */
export async function merge(branchId: string): Promise<Record<string, string>> {
  const mb = await exampleSpace();
  const result = await mb.branches.merge(
    branchId,
    { message: "Docs: Team plan price (reviewed)" },
    { idempotencyKey: `merge-${branchId}-${randomUUID()}` },
  );
  const versions: Record<string, string> = {};
  for (const item of result.merged_items) versions[item.path] = item.version_id ?? "";
  if (result.skipped_items.length > 0) console.log("skipped:", result.skipped_items);
  return versions;
}

if (import.meta.main) {
  const [branchId, flag] = process.argv.slice(2);
  if (branchId === undefined) throw new Error("usage: node merge.ts <branch-id> [--discard]");
  if (flag === "--discard") {
    await (await exampleSpace()).branches.abandon(branchId);
    console.log(`branch ${branchId} abandoned; main never changed`);
  } else {
    const versions = await merge(branchId);
    for (const [path, version] of Object.entries(versions)) console.log(`merged ${path} -> ${version}`);
  }
}
