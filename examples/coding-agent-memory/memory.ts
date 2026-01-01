// The command a coding agent calls (from a hook, a tool or its instructions file) to use the project's memory.
//
//   node memory.ts brief "add retries to the payment client"     the brief for a task, ready for the prompt
//   node memory.ts decide --title "..." --context "..." --decision "..." [--consequences "..."]
//   node memory.ts prefer "Use pnpm, never npm"
//   node memory.ts why "Why do payment calls carry idempotency keys?"
//   node memory.ts session <session-id> < messages.json        [{ "role": "user", "content": "..." }, ...]
//
// The repository is --repo, else MIRABASE_PROJECT, else the `origin` remote of the git repository you are in (host and
// path, so the SSH and HTTPS forms of one remote are the same repository), else the name of the current directory.
// MIRABASE_API_KEY (and MIRABASE_API_URL for another deployment) as for the SDK.
import { execFileSync } from "node:child_process";
import { basename } from "node:path";
import { parseArgs } from "node:util";

import { ProjectMemory } from "./project-memory.ts";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    repo: { type: "string" },
    title: { type: "string" },
    context: { type: "string" },
    decision: { type: "string" },
    consequences: { type: "string" },
    budget: { type: "string" },
  },
});

function repository(): string {
  if (values.repo !== undefined) return values.repo;
  if (process.env.MIRABASE_PROJECT) return process.env.MIRABASE_PROJECT;
  try {
    // The whole remote, host included: ProjectMemory.open normalises it, so the SSH and HTTPS forms are one repository.
    const remote = execFileSync("git", ["config", "--get", "remote.origin.url"], { encoding: "utf8" }).trim();
    if (remote !== "") return remote;
  } catch {
    // Not a git repository, or no origin.
  }
  return basename(process.cwd());
}

function required(name: "title" | "context" | "decision"): string {
  const value = values[name];
  if (value === undefined || value === "") throw new Error(`--${name} is required`);
  return value;
}

function messagesFrom(json: string): { role: string; content: string }[] {
  const parsed: unknown = JSON.parse(json);
  const valid =
    Array.isArray(parsed) &&
    parsed.every(
      (message: unknown) =>
        typeof message === "object" &&
        message !== null &&
        typeof (message as { role?: unknown }).role === "string" &&
        typeof (message as { content?: unknown }).content === "string",
    );
  if (!valid) throw new Error("stdin must be a JSON array of { role, content } messages");
  return parsed as { role: string; content: string }[];
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

const [command, ...rest] = positionals;
const text = rest.join(" ");
const project = await ProjectMemory.open(repository());

switch (command) {
  case "brief": {
    const brief = await project.brief(text, values.budget === undefined ? undefined : Number(values.budget));
    console.log(brief.rendered?.text ?? brief.items.map((item) => `[${item.citation_id}] ${item.text}`).join("\n\n"));
    break;
  }
  case "decide": {
    const recorded = await project.decide({
      title: required("title"),
      context: required("context"),
      decision: required("decision"),
      consequences: values.consequences,
    });
    console.log(`${recorded.path} (version ${recorded.versionId})`);
    break;
  }
  case "prefer":
    console.log(`remembered: ${await project.prefer(text)}`);
    break;
  case "why": {
    const why = await project.why(text);
    console.log(why.text);
    for (const [index, citation] of why.citations.entries()) {
      console.log(`  [${index + 1}] ${citation.path} @ ${citation.versionId}`);
    }
    break;
  }
  case "session": {
    const messages = messagesFrom(await readStdin());
    console.log(`stored as ${await project.recordSession(text, messages)}`);
    break;
  }
  default:
    console.error("usage: node memory.ts brief|decide|prefer|why|session ... (see the top of memory.ts)");
    process.exitCode = 2;
}
