/**
 * Zep has no export file: you save what its list endpoints return. This reads those responses, alone or put
 * together in one object.
 *
 * - Messages of a thread: `{ messages: [...] }` (also the older session memory response) or `{ items: [...] }`, or
 *   a bare array of messages. One conversation; its id is `thread_id` / `thread_uuid` / `session_id` when the file
 *   has one, else the name you pass (the file name).
 * - Graph edges (facts): a bare array, `{ edges }`, `{ facts }`, `{ relevant_facts }`, or `{ items }` of edges. Each
 *   fact that still holds becomes one memory; a fact with `invalid_at` or `expired_at` is left out.
 * - Episodes: `{ episodes }` or a list of them. Text and JSON episodes become text Entries; episodes that are thread
 *   messages are left out (import the thread instead).
 * - A bundle you assemble: `{ user_id?, threads: [{ thread_id, user_id?, messages }], edges?, episodes? }`.
 *
 * Nodes and their summaries are derived data and are not imported. Only user and assistant messages are kept.
 */
import {
  conversation,
  type Fields,
  instant,
  isObject,
  keyOf,
  type Plan,
  type PlanItem,
  type PlanMessage,
  SkipLog,
  statement,
  text,
  unique,
} from "../plan.js";

const ROLES: Record<string, string | undefined> = { user: "user", human: "user", assistant: "assistant", ai: "assistant" };
const DROPPED_ROLES = new Set(["system", "tool", "function", "norole"]);

const isEdge = (row: unknown) => isObject(row) && typeof row.fact === "string";
const isMessage = (row: unknown) => isObject(row) && typeof row.content === "string" && (typeof row.role === "string" || typeof row.role_type === "string") && row.source === undefined;
const isEpisode = (row: unknown) => isObject(row) && typeof row.content === "string" && typeof row.source === "string";
const isLegacyFact = (row: unknown) => isObject(row) && typeof row.content === "string" && row.role === undefined && row.role_type === undefined && row.source === undefined;

function ownerOf(...holders: (Fields | undefined)[]): string | undefined {
  for (const holder of holders) {
    const owner = holder === undefined ? undefined : (text(holder.user_id) ?? text(holder.user_uuid));
    if (owner !== undefined) return owner;
  }
  return undefined;
}

function messagesOf(list: readonly unknown[], skipped: SkipLog): PlanMessage[] {
  const messages: PlanMessage[] = [];
  for (const row of list) {
    if (!isObject(row)) {
      skipped.add("not_an_object");
      continue;
    }
    // v3 has the kind of speaker in `role_type` and a display name in `role`; v4 has the kind in `role`.
    const named = (text(row.role_type) ?? text(row.role) ?? "").toLowerCase();
    const content = text(row.content);
    if (content === undefined) {
      skipped.add("empty");
      continue;
    }
    if (DROPPED_ROLES.has(named)) {
      skipped.add(`message_role_${named}`);
      continue;
    }
    const timestamp = instant(row.created_at);
    messages.push({ role: ROLES[named] ?? (named === "" ? "user" : named), content, ...(timestamp === undefined ? {} : { timestamp }) });
  }
  return messages;
}

function facts(list: readonly unknown[], owner: string | undefined, skipped: SkipLog, items: PlanItem[]): void {
  list.forEach((row, index) => {
    if (!isObject(row)) return skipped.add("not_an_object");
    const body = text(row.fact) ?? text(row.content);
    if (body === undefined) return skipped.add("empty");
    if (text(row.invalid_at) !== undefined || text(row.expired_at) !== undefined) return skipped.add("fact_no_longer_valid");
    items.push(
      statement("zep", text(row.uuid) ?? `fact-${String(index)}`, body.trim(), {
        owner: ownerOf(row) ?? owner,
        occurredAt: instant(row.valid_at) ?? instant(row.created_at),
        label: "Zep fact",
      }),
    );
  });
}

function episodes(list: readonly unknown[], owner: string | undefined, skipped: SkipLog, items: PlanItem[]): void {
  list.forEach((row, index) => {
    if (!isObject(row)) return skipped.add("not_an_object");
    const body = text(row.content);
    if (body === undefined) return skipped.add("empty");
    if (row.source === "message") return skipped.add("episode_of_a_thread_message");
    const id = text(row.uuid) ?? `episode-${String(index)}`;
    const occurredAt = instant(row.reference_time) ?? instant(row.created_at);
    const described = text(row.source_description);
    const entryOwner = ownerOf(row) ?? owner;
    items.push({
      type: "text",
      key: keyOf("zep", "text", id, body),
      title: `Zep episode: ${described ?? Array.from(body.trim().split("\n", 1)[0] ?? "").slice(0, 80).join("")}`,
      text: body,
      sourceId: id,
      ...(occurredAt === undefined ? {} : { occurredAt }),
      ...(entryOwner === undefined ? {} : { owner: entryOwner }),
    });
  });
}

function thread(holder: Fields, list: readonly unknown[], fallbackId: string | undefined, owner: string | undefined, skipped: SkipLog, items: PlanItem[]): void {
  const first = list.find(isObject);
  const id = text(holder.thread_id) ?? text(holder.session_id) ?? text(holder.thread_uuid) ?? text(holder.uuid) ?? (first === undefined ? undefined : text(first.thread_uuid)) ?? fallbackId;
  if (id === undefined) throw new Error("A Zep thread in the file has no id: give it `thread_id`, or import the file on its own so its name is used.");
  const messages = messagesOf(list, skipped);
  if (messages.length === 0) return;
  items.push(...conversation("zep", `zep-${id}`, messages, { owner: ownerOf(holder) ?? owner, title: `Zep thread ${id}` }));
}

function sort(list: readonly unknown[], fallbackId: string | undefined, owner: string | undefined, skipped: SkipLog, items: PlanItem[]): boolean {
  if (list.length === 0) return true;
  if (list.some(isEdge)) facts(list, owner, skipped, items);
  else if (list.some(isEpisode)) episodes(list, owner, skipped, items);
  else if (list.some(isMessage)) thread({}, list, fallbackId, owner, skipped, items);
  else return false;
  return true;
}

export function planZep(root: unknown, options: { name?: string } = {}): Plan {
  const skipped = new SkipLog();
  const items: PlanItem[] = [];
  const notes: string[] = [];
  if (Array.isArray(root)) {
    if (!sort(root, options.name, undefined, skipped, items)) throw new Error("Not a Zep list: expected messages, graph edges or episodes.");
  } else if (isObject(root)) {
    const owner = ownerOf(root);
    let read = false;
    for (const name of ["threads", "sessions"]) {
      const list = root[name];
      if (!Array.isArray(list)) continue;
      read = true;
      for (const holder of list) {
        if (!isObject(holder)) continue;
        const inner = Array.isArray(holder.messages) ? holder.messages : Array.isArray(holder.items) ? holder.items : [];
        thread(holder, inner, undefined, owner, skipped, items);
      }
    }
    if (Array.isArray(root.messages)) {
      read = true;
      thread(root, root.messages, options.name, owner, skipped, items);
    }
    for (const name of ["edges", "facts", "relevant_facts"]) {
      const list = root[name];
      if (!Array.isArray(list)) continue;
      read = true;
      // The oldest responses list facts as plain strings.
      facts(list.map((row) => (typeof row === "string" ? { fact: row } : row)).filter((row) => isEdge(row) || isLegacyFact(row)), owner, skipped, items);
    }
    if (Array.isArray(root.episodes)) {
      read = true;
      episodes(root.episodes, owner, skipped, items);
    }
    if (Array.isArray(root.items)) read = sort(root.items, options.name, owner, skipped, items) || read;
    if (Array.isArray(root.nodes)) {
      read = true;
      skipped.add("graph_node", root.nodes.length);
    }
    if (!read) throw new Error("Not a Zep response: expected `messages`, `items`, `threads`, `edges`, `facts` or `episodes`.");
    if (typeof root.next_cursor === "string" && root.next_cursor !== "") notes.push("The file is one page of a longer list (`next_cursor` is set): export the other pages too.");
  } else {
    throw new Error("Not a Zep response: expected a JSON object or array.");
  }
  return { source: "zep", items: unique(items, skipped), skipped: skipped.list(), notes };
}
