/**
 * Letta: an agent file (`.af`, the JSON its agent export returns), or what its list endpoints return.
 *
 * - Agent file: `{ agents: [{ id, name?, messages, block_ids? }], blocks: [{ id, label, value }] }`. An older
 *   single-agent file (`messages` and `core_memory` at the top) is read the same way on a best-effort basis.
 *   Memory blocks become files at `/imports/letta/<agent>/<label>.md`: a block is standing context that is edited
 *   as a whole, which is what a file is. The agent's messages become one conversation.
 * - Archival passages (a bare array, or `{ passages }`): each becomes a memory, or a text Entry when it is long.
 * - A message list from the API (a bare array with `message_type`): one conversation.
 *
 * Only what the user and the assistant said is kept. System prompts, tool calls and their results, reasoning,
 * heartbeats and login events are left out; so are tools, sources, files and MCP servers in an agent file. A user
 * message Letta stored inside a JSON envelope is unwrapped, and a reply sent through `send_message` is read from
 * the tool call.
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

function contentText(content: unknown): string | undefined {
  if (typeof content === "string") return text(content);
  if (!Array.isArray(content)) return undefined;
  const parts = content.flatMap((part) => (isObject(part) && part.type === "text" && typeof part.text === "string" ? [part.text] : []));
  return text(parts.join("\n"));
}

function json(value: string): unknown {
  const trimmed = value.trim();
  if (!trimmed.startsWith("{")) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    return undefined;
  }
}

/** What the user typed, when Letta stored it inside `{ "type": "user_message", "message": "…" }`. */
function userText(body: string, skipped: SkipLog): string | undefined {
  const envelope = json(body);
  if (!isObject(envelope) || typeof envelope.type !== "string") return body;
  if (envelope.type === "user_message") return text(envelope.message);
  // Heartbeats, logins and system alerts are events of the runtime, not something the user said.
  skipped.add(`event_${envelope.type}`);
  return undefined;
}

/** A reply the agent sent with its `send_message` tool. */
function sentMessage(row: Fields): string | undefined {
  const calls = Array.isArray(row.tool_calls) ? row.tool_calls : [];
  const sent: string[] = [];
  for (const call of calls) {
    const made = isObject(call) && isObject(call.function) ? call.function : undefined;
    if (made === undefined || made.name !== "send_message" || typeof made.arguments !== "string") continue;
    const parsed = json(made.arguments);
    const message = isObject(parsed) ? text(parsed.message) : undefined;
    if (message !== undefined) sent.push(message);
  }
  return text(sent.join("\n"));
}

const TYPE_ROLES: Record<string, "user" | "assistant" | undefined> = { user_message: "user", assistant_message: "assistant" };

function messagesOf(list: readonly unknown[], skipped: SkipLog): PlanMessage[] {
  const messages: PlanMessage[] = [];
  for (const row of list) {
    if (!isObject(row)) {
      skipped.add("not_an_object");
      continue;
    }
    const kind = text(row.message_type);
    const role = kind === undefined ? text(row.role) : TYPE_ROLES[kind];
    if (role !== "user" && role !== "assistant") {
      skipped.add(`message_${kind ?? text(row.role) ?? "unknown"}`);
      continue;
    }
    const body = contentText(row.content);
    const content = role === "user" ? (body === undefined ? undefined : userText(body, skipped)) : (body ?? sentMessage(row));
    if (content === undefined) {
      if (role === "assistant" || body === undefined) skipped.add("no_text");
      continue;
    }
    const timestamp = instant(row.created_at) ?? instant(row.date);
    messages.push({ role, content, ...(timestamp === undefined ? {} : { timestamp }) });
  }
  return messages;
}

function segment(value: string): string {
  const safe = value.normalize("NFKC").replace(/[^\p{L}\p{N}._-]+/gu, "-").replace(/^[-.]+|[-.]+$/gu, "");
  return safe === "" ? "unnamed" : safe.slice(0, 80);
}

function blocks(list: readonly unknown[], folder: string, skipped: SkipLog, items: PlanItem[]): void {
  for (const block of list) {
    if (!isObject(block)) continue;
    const value = text(block.value);
    const label = text(block.label);
    if (value === undefined || label === undefined) {
      skipped.add("empty_block");
      continue;
    }
    const path = `/imports/letta/${folder}/${segment(label)}.md`;
    items.push({ type: "file", key: keyOf("letta", "file", path, value), path, text: value.endsWith("\n") ? value : `${value}\n`, sourceId: text(block.id) ?? label });
  }
}

function passages(list: readonly unknown[], skipped: SkipLog, items: PlanItem[]): void {
  list.forEach((row, index) => {
    if (!isObject(row)) return skipped.add("not_an_object");
    if (row.is_deleted === true) return skipped.add("deleted_passage");
    const body = text(row.text);
    if (body === undefined) return skipped.add("empty");
    items.push(statement("letta", text(row.id) ?? `passage-${String(index)}`, body.trim(), { occurredAt: instant(row.created_at), label: "Letta passage" }));
  });
}

function agent(holder: Fields, allBlocks: readonly unknown[], index: number, skipped: SkipLog, items: PlanItem[]): Set<unknown> {
  const id = text(holder.id) ?? `agent-${String(index)}`;
  const name = text(holder.name);
  const folder = segment(name ?? id);
  const wanted = new Set(Array.isArray(holder.block_ids) ? holder.block_ids : []);
  const own = allBlocks.filter((block) => isObject(block) && wanted.has(block.id));
  // Blocks written inside the agent (older files) belong to it too.
  const inline = [holder.core_memory, isObject(holder.memory) ? holder.memory.blocks : undefined, holder.blocks].flatMap((list) => (Array.isArray(list) ? list : []));
  blocks([...own, ...inline], folder, skipped, items);
  const messages = messagesOf(Array.isArray(holder.messages) ? holder.messages : [], skipped);
  if (messages.length > 0) items.push(...conversation("letta", `letta-${id}`, messages, { title: `Letta agent ${name ?? id}` }));
  return new Set(own);
}

const isPassage = (row: unknown) => isObject(row) && typeof row.text === "string" && row.role === undefined && row.message_type === undefined;
const isApiMessage = (row: unknown) => isObject(row) && typeof row.message_type === "string";

export function planLetta(root: unknown, options: { name?: string } = {}): Plan {
  const skipped = new SkipLog();
  const items: PlanItem[] = [];
  const notes: string[] = [];
  if (Array.isArray(root)) {
    if (root.some(isApiMessage)) {
      const messages = messagesOf(root, skipped);
      const first = root.find(isObject);
      const id = (first === undefined ? undefined : text(first.agent_id)) ?? options.name;
      if (id === undefined) throw new Error("This Letta message list does not say which agent it is from: import the file on its own so its name is used.");
      if (messages.length > 0) items.push(...conversation("letta", `letta-${id}`, messages, { title: `Letta agent ${id}` }));
    } else if (root.length === 0 || root.some(isPassage)) {
      passages(root, skipped, items);
    } else {
      throw new Error("Not a Letta list: expected archival passages or messages.");
    }
  } else if (isObject(root)) {
    const allBlocks = Array.isArray(root.blocks) ? root.blocks : [];
    if (Array.isArray(root.agents)) {
      const claimed = new Set<unknown>();
      root.agents.forEach((holder, index) => {
        if (isObject(holder)) for (const block of agent(holder, allBlocks, index, skipped, items)) claimed.add(block);
      });
      blocks(allBlocks.filter((block) => !claimed.has(block)), "shared", skipped, items);
      for (const name of ["tools", "sources", "files", "mcp_servers", "groups", "skills"]) {
        const list = root[name];
        if (Array.isArray(list) && list.length > 0) skipped.add(`agent_file_${name}`, list.length);
      }
    } else if (Array.isArray(root.messages) || root.core_memory !== undefined) {
      notes.push("Read as an older single-agent file: check the plan before applying it.");
      agent({ id: options.name, ...root }, [], 0, skipped, items);
    } else if (!Array.isArray(root.passages)) {
      throw new Error("Not a Letta agent file: expected `agents`, or `messages` with `core_memory`, or `passages`.");
    }
    if (Array.isArray(root.passages)) passages(root.passages, skipped, items);
  } else {
    throw new Error("Not a Letta export: expected a JSON object or array.");
  }
  return { source: "letta", items: unique(items, skipped), skipped: skipped.list(), notes };
}
