/**
 * Mem0: the list of memories as its API returns it (`get_all`, or the list endpoint). Accepted envelopes: a bare
 * array, `{ results: [...] }` (with or without paging fields and `relations`), and `{ memories: [...] }`.
 *
 * Each memory becomes one Mirabase memory. Its owner is `user_id`, or `agent:<agent_id>` when it has no user.
 * Left out: empty rows, rows that have expired (`expiration_date` in the past) and rows the source marks as replaced
 * (`replaced_by`). Graph `relations` are not imported: Mirabase derives its own from the memories. Mem0's structured
 * "memory export" is a model-written extract in a shape you choose, not a dump, so it is not a format this reads.
 */
import { type Fields, instant, isObject, type Plan, type PlanItem, SkipLog, statement, text, unique } from "../plan.js";

function rows(root: unknown): unknown[] | undefined {
  if (Array.isArray(root)) return root;
  if (!isObject(root)) return undefined;
  for (const name of ["results", "memories", "items"]) {
    const value = root[name];
    if (Array.isArray(value)) return value;
    // An older envelope nests the list once more.
    if (isObject(value) && Array.isArray(value.results)) return value.results;
  }
  return undefined;
}

function ownerOf(row: Fields): string | undefined {
  const user = text(row.user_id);
  if (user !== undefined) return user;
  const agent = text(row.agent_id);
  return agent === undefined ? undefined : `agent:${agent}`;
}

function expired(row: Fields, today: string): boolean {
  const date = text(row.expiration_date);
  return date !== undefined && date.slice(0, 10) < today;
}

function memoryKind(row: Fields): string {
  const categories = Array.isArray(row.categories) ? row.categories : [];
  return categories.some((category) => typeof category === "string" && /preference/iu.test(category)) ? "preference" : "decision";
}

export function planMem0(root: unknown, options: { now?: Date } = {}): Plan {
  const list = rows(root);
  if (list === undefined) throw new Error("Not a Mem0 memory list: expected an array, or an object with `results` or `memories`.");
  const today = (options.now ?? new Date()).toISOString().slice(0, 10);
  const skipped = new SkipLog();
  const items: PlanItem[] = [];
  list.forEach((row, index) => {
    if (!isObject(row)) return skipped.add("not_an_object");
    const body = text(row.memory) ?? text(row.text) ?? (isObject(row.data) ? text(row.data.memory) : undefined);
    if (body === undefined) return skipped.add("empty");
    if (expired(row, today)) return skipped.add("expired");
    if (text(row.replaced_by) !== undefined) return skipped.add("replaced");
    const id = text(row.id) ?? `row-${String(index)}`;
    items.push(statement("mem0", id, body.trim(), { owner: ownerOf(row), memoryKind: memoryKind(row), occurredAt: instant(row.created_at), label: "Mem0 memory" }));
  });
  const notes: string[] = [];
  if (isObject(root) && root.relations !== undefined && root.relations !== null) notes.push("Graph relations in the file were not imported.");
  if (isObject(root) && typeof root.next === "string" && root.next !== "") notes.push("The file is one page of a longer list (`next` is set): export the other pages too.");
  return { source: "mem0", items: unique(items, skipped), skipped: skipped.list(), notes };
}
