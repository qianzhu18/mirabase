/** Applies a plan to Mirabase, or describes what applying it would do. */
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

import type { Plan, PlanItem } from "./plan.js";

/** What the importer needs from a `Mirabase` client. Pass the client itself. */
export interface Target {
  readonly memories: { create(body: { scope: "project"; kind: string; text: string }, options?: { idempotencyKey?: string }): Promise<unknown> };
  readonly entries: {
    ingest(
      body: { kind: "text"; text: string; title?: string; occurred_at?: string; metadata?: Record<string, string>; redact_secrets?: boolean },
      options?: { idempotencyKey?: string },
    ): Promise<unknown>;
  };
  readonly conversations: {
    add(
      messages: readonly { role: string; content: string; timestamp?: string }[],
      options: { sessionId: string; title?: string; metadata?: Record<string, string>; redactSecrets?: boolean; idempotencyKey?: string },
    ): Promise<unknown>;
  };
  readonly files: { write(path: string, body: string, options?: { idempotencyKey?: string }): Promise<unknown> };
  space(spaceId: string): Target;
  spaceFor(externalId: string): Promise<Target>;
}

export interface Placement {
  /** Put everything in this Space, whoever the source filed it under. */
  readonly space?: string | undefined;
  /** Give each owner in the source a Space of their own, found or made by this id (`<prefix><owner>`). */
  readonly spacePerOwner?: boolean | undefined;
  readonly spacePrefix?: string | undefined;
}

export interface ApplyOptions extends Placement {
  /** Keys already written, from an earlier run. Updated as items are written. */
  readonly done?: Set<string> | undefined;
  /** Called after each item is written, so progress can be saved. */
  readonly onWritten?: ((key: string) => void) | undefined;
  /** Ask Mirabase to replace what looks like a credential in conversations and texts. Default true. */
  readonly redactSecrets?: boolean | undefined;
}

export interface Summary {
  readonly source: string;
  readonly total: number;
  readonly byType: Record<PlanItem["type"], number>;
  /** Owner (`""` for none) to the number of items filed under it. */
  readonly owners: Record<string, number>;
  readonly skipped: Plan["skipped"];
  readonly notes: readonly string[];
}

export interface Failure {
  readonly key: string;
  readonly type: PlanItem["type"];
  readonly sourceId?: string;
  readonly message: string;
}

export interface Report {
  readonly written: number;
  readonly alreadyDone: number;
  readonly failed: readonly Failure[];
  /** Set when the run stopped early because no further write could succeed. */
  readonly stopped?: string;
}

export function summarize(plan: Plan): Summary {
  const byType: Summary["byType"] = { memory: 0, text: 0, conversation: 0, file: 0 };
  const owners: Record<string, number> = {};
  for (const item of plan.items) {
    byType[item.type] += 1;
    owners[item.owner ?? ""] = (owners[item.owner ?? ""] ?? 0) + 1;
  }
  return { source: plan.source, total: plan.items.length, byType, owners, skipped: plan.skipped, notes: plan.notes };
}

export function mergePlans(plans: readonly Plan[]): Plan {
  const first = plans[0];
  if (first === undefined) throw new Error("No file to import.");
  const seen = new Set<string>();
  const items: PlanItem[] = [];
  const skipped = new Map<string, number>();
  for (const plan of plans) {
    for (const item of plan.items) {
      if (seen.has(item.key)) skipped.set("duplicate", (skipped.get("duplicate") ?? 0) + 1);
      else {
        seen.add(item.key);
        items.push(item);
      }
    }
    for (const { reason, count } of plan.skipped) skipped.set(reason, (skipped.get(reason) ?? 0) + count);
  }
  return {
    source: first.source,
    items,
    skipped: [...skipped].map(([reason, count]) => ({ reason, count })),
    notes: [...new Set(plans.flatMap((plan) => plan.notes))],
  };
}

/**
 * Why the plan cannot be applied as asked, or undefined. Items filed under different end users must not land in one
 * Space by accident: memories of one would be recalled for another.
 */
export function placementProblem(plan: Plan, placement: Placement): string | undefined {
  if (placement.space !== undefined && placement.spacePerOwner === true) return "Choose --space or --space-per-user, not both.";
  if (placement.space !== undefined || placement.spacePerOwner === true) return undefined;
  const owners = new Set(plan.items.map((item) => item.owner ?? ""));
  if (owners.size <= 1) return undefined;
  return `The file holds data of ${String(owners.size)} different users. Pass --space-per-user to give each a Space of their own, or --space <id> to put everything in one Space on purpose.`;
}

/** Errors after which trying the next item is pointless: the key is wrong, lacks the right, or the account cannot write. */
const FATAL_STATUS = new Set([401, 402, 403]);

async function writeItem(target: Target, item: PlanItem, source: string, redactSecrets: boolean): Promise<void> {
  const idempotencyKey = item.key;
  const metadata = { imported_from: source, ...(item.sourceId === undefined || item.sourceId.length > 256 ? {} : { source_id: item.sourceId }) };
  switch (item.type) {
    case "memory":
      await target.memories.create({ scope: "project", kind: item.memoryKind, text: item.text }, { idempotencyKey });
      return;
    case "text":
      await target.entries.ingest(
        { kind: "text", text: item.text, title: item.title, metadata, redact_secrets: redactSecrets, ...(item.occurredAt === undefined ? {} : { occurred_at: item.occurredAt }) },
        { idempotencyKey },
      );
      return;
    case "conversation":
      await target.conversations.add(item.messages, {
        sessionId: item.sessionId,
        metadata,
        redactSecrets,
        idempotencyKey,
        ...(item.title === undefined ? {} : { title: item.title }),
      });
      return;
    case "file":
      await target.files.write(item.path, item.text, { idempotencyKey });
      return;
  }
}

export async function applyPlan(target: Target, plan: Plan, options: ApplyOptions = {}): Promise<Report> {
  const problem = placementProblem(plan, options);
  if (problem !== undefined) throw new Error(problem);
  const done = options.done ?? new Set<string>();
  const spaces = new Map<string, Target>();
  const targetFor = async (owner: string | undefined): Promise<Target> => {
    if (options.space !== undefined) return target.space(options.space);
    if (options.spacePerOwner !== true || owner === undefined) return target;
    let pinned = spaces.get(owner);
    if (pinned === undefined) {
      pinned = await target.spaceFor(`${options.spacePrefix ?? ""}${owner}`);
      spaces.set(owner, pinned);
    }
    return pinned;
  };
  let written = 0;
  let alreadyDone = 0;
  const failed: Failure[] = [];
  for (const item of plan.items) {
    if (done.has(item.key)) {
      alreadyDone += 1;
      continue;
    }
    try {
      await writeItem(await targetFor(item.owner), item, plan.source, options.redactSecrets ?? true);
      done.add(item.key);
      options.onWritten?.(item.key);
      written += 1;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failed.push({ key: item.key, type: item.type, message, ...(item.sourceId === undefined ? {} : { sourceId: item.sourceId }) });
      const status = typeof error === "object" && error !== null ? (error as { status?: unknown }).status : undefined;
      if (typeof status === "number" && FATAL_STATUS.has(status)) return { written, alreadyDone, failed, stopped: message };
    }
  }
  return { written, alreadyDone, failed };
}

/** The keys an earlier run wrote, kept in a small JSON file beside the export. */
export function readState(file: string): Set<string> {
  if (!existsSync(file)) return new Set();
  const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
  const keys = typeof parsed === "object" && parsed !== null ? (parsed as { done?: unknown }).done : undefined;
  if (!Array.isArray(keys)) throw new Error(`${file} is not an import state file.`);
  return new Set(keys.filter((key): key is string => typeof key === "string"));
}

export function writeState(file: string, done: ReadonlySet<string>): void {
  const temporary = `${file}.tmp`;
  writeFileSync(temporary, `${JSON.stringify({ version: 1, done: [...done] })}\n`, { mode: 0o600 });
  renameSync(temporary, file);
}
