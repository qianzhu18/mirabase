// Project memory for a coding agent: one Space per repository holds the decisions (versioned ADR files), the team's
// standing preferences (memories) and what past sessions learned (conversations). An agent reads a brief at the start
// of a session, writes decisions as it makes them, and asks why something was chosen, with the files it came from.
import { createHash } from "node:crypto";

import {
  type Answer,
  type ContextResponse,
  Mirabase,
  MirabaseError,
  MirabaseNotFoundError,
  responseMeta,
} from "@mirabase/sdk/developer";

export interface Decision {
  /** One line, such as "Retry payment calls with idempotency keys". */
  readonly title: string;
  /** Why the question came up. */
  readonly context: string;
  /** What was decided. */
  readonly decision: string;
  /** What it costs, or what was given up. */
  readonly consequences?: string | undefined;
  readonly status?: "proposed" | "accepted" | "superseded" | undefined;
}

export interface RecordedDecision {
  readonly path: string;
  readonly versionId: string;
  readonly previousVersionId: string | undefined;
}

export interface Citation {
  readonly path: string;
  readonly versionId: string;
  readonly title: string;
}

export interface Why {
  readonly answered: boolean;
  readonly text: string;
  readonly citations: readonly Citation[];
  /** Tokens this question was charged, on deployments that sell tokens. */
  readonly tokensCharged: number | undefined;
  /** Requests this key may still make right now, from the response's `RateLimit-Remaining`. */
  readonly rateLimitRemaining: number | undefined;
  /** Quote it when you report a problem with this answer. */
  readonly requestId: string | undefined;
}

const DECISIONS = "/decisions";

/**
 * The canonical identity of a repository: `host/owner/name` for a git remote, the name as given otherwise.
 *
 * The SSH and HTTPS forms of one remote are one repository: `git@github.com:acme/api.git`,
 * `ssh://git@github.com:22/acme/api`, `https://github.com/acme/api` and `https://user:token@github.com/Acme/API.git/` all
 * give `github.com/acme/api`. User names, tokens, ports, a trailing `.git` and slashes are dropped, and the whole
 * identity is lower-cased (the common git hosts treat owner and name case-insensitively). Nothing else is folded:
 * `acme/payments-api` and `acme/payments_api` stay two repositories.
 */
export function normalizeRepository(repository: string): string {
  let value = repository.trim();
  let host = "";
  const url = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]*@)?([^/:]+)(?::\d*)?(\/.*)?$/iu.exec(value);
  const scp = /^(?:[^@/]+@)?([^/:]+):(?!\/\/)(.*)$/u.exec(value);
  if (url !== null) {
    host = url[1] ?? "";
    value = url[2] ?? "";
  } else if (scp !== null) {
    host = scp[1] ?? "";
    value = scp[2] ?? "";
  }
  const path = value
    .split("/")
    .filter((part) => part !== "" && part !== ".")
    .join("/")
    .replace(/\.git$/iu, "");
  if (path === "" || path.split("/").includes("..")) throw new Error(`"${repository}" does not name a repository`);
  return (host === "" ? path : `${host}/${path}`).toLowerCase();
}

/**
 * The external id of the repository's Space: a readable slug of its identity plus a digest of the identity itself,
 * so two repositories whose names differ only in punctuation (`payments-api`, `payments_api`) never share a Space.
 */
export function repositoryKey(repository: string): string {
  const identity = normalizeRepository(repository);
  const digest = createHash("sha256").update(identity).digest("hex").slice(0, 12);
  const readable = identity
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 80);
  return `repo-${readable}-${digest}`;
}

function slug(title: string): string {
  return (
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/gu, "-")
      .replace(/^-+|-+$/gu, "")
      .slice(0, 60) || "decision"
  );
}

function adr(number: number, decision: Decision): string {
  const lines = [
    `# ${String(number).padStart(4, "0")}. ${decision.title}`,
    "",
    `Status: ${decision.status ?? "accepted"}`,
    "",
    "## Context",
    "",
    decision.context,
    "",
    "## Decision",
    "",
    decision.decision,
  ];
  if (decision.consequences !== undefined) lines.push("", "## Consequences", "", decision.consequences);
  return `${lines.join("\n")}\n`;
}

export class ProjectMemory {
  /** A client pinned to this repository's Space: every read and write below stays inside it. */
  readonly client: Mirabase;
  /** The normalised identity, such as `github.com/acme/api` (see {@link normalizeRepository}). */
  readonly repository: string;

  private constructor(client: Mirabase, repository: string) {
    this.client = client;
    this.repository = repository;
  }

  /** The repository's Space, created on first use. `repository` is a git remote URL, or a name such as `acme/api`. */
  static async open(repository: string, root = new Mirabase()): Promise<ProjectMemory> {
    const identity = normalizeRepository(repository);
    const client = await root.spaceFor(repositoryKey(identity), { name: `Project memory: ${identity}` });
    return new ProjectMemory(client, identity);
  }

  /**
   * What the agent should know before it starts on `task`: decisions, preferences and lessons from earlier sessions,
   * laid out as text for the prompt within a token budget, each source under its citation id.
   */
  async brief(task: string, budgetTokens = 1500): Promise<ContextResponse> {
    return this.client.context(task, { purpose: "coding", budget_tokens: budgetTokens, render: "compact" });
  }

  /**
   * Writes a new decision record, `/decisions/NNNN-<title>.md`. The number is the next free one; `createOnly` makes
   * two agents that pick the same number at once fail instead of overwriting each other, and the loser takes the next.
   */
  async decide(decision: Decision): Promise<RecordedDecision> {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const number = (await this.lastDecisionNumber()) + 1;
      const path = `${DECISIONS}/${String(number).padStart(4, "0")}-${slug(decision.title)}.md`;
      try {
        const written = await this.client.files.write(path, adr(number, decision), {
          contentType: "text/markdown",
          createOnly: true,
          waitSeconds: 10,
          metadata: { kind: "decision", status: decision.status ?? "accepted" },
        });
        return { path, versionId: written.version_id, previousVersionId: written.previous_version_id };
      } catch (error) {
        // Only "the path is taken" (412 precondition_failed from `If-None-Match: *`) means another agent took the
        // number; any other conflict, such as 409 job_in_flight, is a real failure.
        const taken = error instanceof MirabaseError && (error.code === "precondition_failed" || error.status === 412);
        if (!taken) throw error;
      }
    }
    throw new Error("Could not find a free decision number after five tries.");
  }

  /**
   * Rewrites a decision record, for example to supersede it. The old text stays as an earlier version, so an answer
   * can still cite what was decided at the time.
   */
  async amend(path: string, number: number, decision: Decision): Promise<RecordedDecision> {
    const written = await this.client.files.write(path, adr(number, decision), {
      contentType: "text/markdown",
      waitSeconds: 10,
      metadata: { kind: "decision", status: decision.status ?? "accepted" },
    });
    return { path, versionId: written.version_id, previousVersionId: written.previous_version_id };
  }

  /** A standing preference of the team, such as "Use pnpm, never npm". Pinned, so it is in every brief. */
  async prefer(text: string): Promise<string> {
    const memory = await this.client.memories.create({ scope: "project", kind: "preference", text, pinned: true });
    return memory.id;
  }

  /**
   * Stores a finished session's conversation. Mirabase distils what is worth keeping in the background; the
   * instructions keep conventions and lessons and leave out code and file contents, and secrets are redacted first.
   */
  async recordSession(sessionId: string, messages: readonly { role: string; content: string }[]): Promise<string> {
    const receipt = await this.client.conversations.add(messages, {
      sessionId,
      title: `Coding session ${sessionId}`,
      redactSecrets: true,
      memoryInstructions:
        "Keep project conventions, decisions, pitfalls found and the user's preferences. Leave out code, file contents and one-off details.",
    });
    return receipt.entry_id;
  }

  /** "Why did we choose X?": an answer from this repository's records, with the file and version each claim came from. */
  async why(question: string): Promise<Why> {
    const answer: Answer = await this.client.answer(question, { purpose: "coding" });
    const meta = responseMeta(answer);
    const citations = answer.citations.map((citation) => ({
      path: citation.path ?? citation.title,
      versionId: citation.version_id,
      title: citation.title,
    }));
    return {
      answered: answer.status === "answered",
      text: answer.answer,
      citations,
      // The response headers (`responseMeta`), else the `usage` the body carries.
      tokensCharged: meta?.tokens?.charged ?? answer.usage?.tokens_charged,
      rateLimitRemaining: meta?.rateLimit?.remaining,
      requestId: meta?.requestId,
    };
  }

  private async lastDecisionNumber(): Promise<number> {
    let last = 0;
    try {
      for await (const node of this.client.tree(DECISIONS)) {
        const number = Number(/^(\d{4})-/u.exec(node.name)?.[1] ?? 0);
        if (node.kind === "file" && number > last) last = number;
      }
    } catch (error) {
      // No decision yet: the folder does not exist.
      if (!(error instanceof MirabaseNotFoundError)) throw error;
    }
    return last;
  }
}
