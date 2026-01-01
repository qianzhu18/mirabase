/**
 * What an export file becomes: a list of things to write to Mirabase, each with a key that is the same every time
 * the same source item is read, so an import can be run again without writing anything twice.
 */
import { createHash } from "node:crypto";

export type Source = "mem0" | "zep" | "letta";

export interface PlanMessage {
  readonly role: string;
  readonly content: string;
  readonly timestamp?: string;
}

interface ItemBase {
  /** Stable for the same source item with the same content. */
  readonly key: string;
  /** The end user (or agent) the source filed this under. Items with different owners should not share a Space. */
  readonly owner?: string;
  /** The item's id in the source, for reports. */
  readonly sourceId?: string;
}

export type PlanItem =
  | (ItemBase & { readonly type: "memory"; readonly text: string; readonly memoryKind: string })
  | (ItemBase & { readonly type: "text"; readonly title: string; readonly text: string; readonly occurredAt?: string })
  | (ItemBase & { readonly type: "conversation"; readonly sessionId: string; readonly title?: string; readonly messages: readonly PlanMessage[] })
  | (ItemBase & { readonly type: "file"; readonly path: string; readonly text: string });

export interface Skipped {
  readonly reason: string;
  readonly count: number;
}

export interface Plan {
  readonly source: Source;
  readonly items: readonly PlanItem[];
  readonly skipped: readonly Skipped[];
  /** Things the reader should know about how the file was read. */
  readonly notes: readonly string[];
}

/** One memory is at most this long in Mirabase; a longer statement is imported as a text Entry. */
export const MEMORY_MAX_CHARACTERS = 2000;
/** Messages per conversation batch (the API takes up to 1000; smaller batches are distilled sooner). */
export const MESSAGES_PER_BATCH = 200;

export function keyOf(source: Source, type: string, id: string, content: string): string {
  const digest = createHash("sha256").update([source, type, id, content].join("\u0000")).digest("hex");
  return `migrate-${source}-${digest.slice(0, 40)}`;
}

export type Fields = Record<string, unknown>;

export function isObject(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

/** An RFC 3339 time with seconds, or nothing when the source's value cannot be read as a time. */
export function instant(value: unknown): string | undefined {
  if (typeof value !== "string" || value === "") return undefined;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? undefined : new Date(parsed).toISOString();
}

/** Counts why items were left out, so the report can say so without listing every one. */
export class SkipLog {
  private readonly counts = new Map<string, number>();

  add(reason: string, count = 1): void {
    if (count > 0) this.counts.set(reason, (this.counts.get(reason) ?? 0) + count);
  }

  list(): Skipped[] {
    return [...this.counts].map(([reason, count]) => ({ reason, count }));
  }
}

/** A statement as a memory, or as a text Entry when it is too long to be one. */
export function statement(
  source: Source,
  id: string,
  body: string,
  options: { owner?: string | undefined; memoryKind?: string; occurredAt?: string | undefined; label: string },
): PlanItem {
  const base = { ...(options.owner === undefined ? {} : { owner: options.owner }), sourceId: id };
  if (Array.from(body).length <= MEMORY_MAX_CHARACTERS) {
    return { type: "memory", key: keyOf(source, "memory", id, body), text: body, memoryKind: options.memoryKind ?? "decision", ...base };
  }
  const firstLine = body.trim().split("\n", 1)[0] ?? "";
  return {
    type: "text",
    key: keyOf(source, "text", id, body),
    title: `${options.label}: ${Array.from(firstLine).slice(0, 80).join("")}`,
    text: body,
    ...(options.occurredAt === undefined ? {} : { occurredAt: options.occurredAt }),
    ...base,
  };
}

/** A conversation as batches of at most {@link MESSAGES_PER_BATCH} messages under one session id. */
export function conversation(
  source: Source,
  sessionId: string,
  messages: readonly PlanMessage[],
  options: { owner?: string | undefined; title?: string | undefined },
): PlanItem[] {
  const items: PlanItem[] = [];
  for (let start = 0; start < messages.length; start += MESSAGES_PER_BATCH) {
    const batch = messages.slice(start, start + MESSAGES_PER_BATCH);
    const part = Math.floor(start / MESSAGES_PER_BATCH);
    items.push({
      type: "conversation",
      key: keyOf(source, "conversation", `${sessionId}#${String(part)}`, JSON.stringify(batch)),
      sessionId,
      messages: batch,
      sourceId: sessionId,
      ...(options.title === undefined ? {} : { title: options.title }),
      ...(options.owner === undefined ? {} : { owner: options.owner }),
    });
  }
  return items;
}

/** The same item read twice (two files that overlap, a list that repeats a row) is planned once. */
export function unique(items: readonly PlanItem[], skipped: SkipLog): PlanItem[] {
  const seen = new Set<string>();
  const kept: PlanItem[] = [];
  for (const item of items) {
    const identity = item.type === "memory" ? `memory\u0000${item.owner ?? ""}\u0000${item.text.trim()}` : item.key;
    if (seen.has(identity)) {
      skipped.add("duplicate");
      continue;
    }
    seen.add(identity);
    kept.push(item);
  }
  return kept;
}
