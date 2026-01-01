/**
 * Connects the agent hosts found on this machine to the Mirabase MCP server by editing their own config files.
 *
 * What it does and does not do:
 * - It reads and writes files under the home directory (or, with `project`, the current directory). It makes no
 *   network request and starts no other program.
 * - No key is written anywhere: each entry names the `MIRABASE_API_KEY` environment variable, VS Code asks for the
 *   key once, and Claude Desktop gets a placeholder to replace by hand.
 * - Only the `mirabase` entry is touched. Everything else in a file is kept; a file that is changed is first copied
 *   to `<file>.mirabase-backup`. A file this code cannot read as plain JSON (comments, a syntax error) is left alone
 *   and the snippet to add by hand is reported instead.
 * - Running it again changes nothing.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import {
  claudeCodeCommand,
  claudeCodeProjectConfig,
  claudeDesktopConfig,
  codexConfigToml,
  cursorServer,
  HOSTS,
  type Host,
  type McpLinkOptions,
  vscodeWorkspaceConfig,
  windsurfServer,
} from "./index.js";

export interface InstallEnvironment {
  readonly home: string;
  readonly platform: NodeJS.Platform;
  /** Only `APPDATA`, `XDG_CONFIG_HOME` and `CODEX_HOME` are read. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Where project files go. */
  readonly cwd: string;
}

export interface InstallOptions extends McpLinkOptions {
  /** Limit to these hosts. Default: every host found. */
  readonly hosts?: readonly Host[] | undefined;
  /** Write project files (`.mcp.json`, `.cursor/mcp.json`, `.vscode/mcp.json`, `.codex/config.toml`) in `cwd`. */
  readonly project?: boolean | undefined;
  /** Report what would change and write nothing. */
  readonly dryRun?: boolean | undefined;
}

export type StepStatus = "written" | "unchanged" | "would-write" | "manual" | "skipped";

export interface InstallStep {
  readonly host: Host;
  readonly status: StepStatus;
  /** The file concerned, when there is one. */
  readonly file?: string;
  /** What is left for the person to do, or why nothing was written. */
  readonly note?: string;
  /** For `manual`: the command to run or the snippet to add. */
  readonly snippet?: string;
}

const NAMES: Record<Host, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  cursor: "Cursor",
  windsurf: "Windsurf",
  vscode: "VS Code",
  "claude-desktop": "Claude Desktop",
};

export function hostName(host: Host): string {
  return NAMES[host];
}

function configHome(environment: InstallEnvironment): string {
  const { home, platform, env } = environment;
  if (platform === "darwin") return join(home, "Library", "Application Support");
  if (platform === "win32") return env.APPDATA ?? join(home, "AppData", "Roaming");
  return env.XDG_CONFIG_HOME ?? join(home, ".config");
}

/** The user-level files of each host: the first is the one written when none exists yet. */
export function userFiles(environment: InstallEnvironment): Record<Host, readonly string[]> {
  const { home, platform, env } = environment;
  const config = configHome(environment);
  // Windsurf reads a build-specific file under ~/.codeium and, in current builds, a shared one under the config home.
  const shared = platform === "win32" ? join(config, "devin") : join(env.XDG_CONFIG_HOME ?? join(home, ".config"), "devin");
  return {
    "claude-code": [join(home, ".claude.json")],
    codex: [join(env.CODEX_HOME ?? join(home, ".codex"), "config.toml")],
    cursor: [join(home, ".cursor", "mcp.json")],
    windsurf: [join(home, ".codeium", "windsurf", "mcp_config.json"), join(shared, "mcp_config.json")],
    vscode: [join(config, "Code", "User", "mcp.json")],
    "claude-desktop": [join(config, "Claude", "claude_desktop_config.json")],
  };
}

/** A host is taken as installed when its config file or its own config folder exists. */
export function detectHosts(environment: InstallEnvironment): Host[] {
  const files = userFiles(environment);
  return HOSTS.filter((host) => {
    // Claude Code's file sits directly in the home directory, so its folder says nothing; ~/.claude is its own.
    if (host === "claude-code") return existsSync(files[host][0] as string) || existsSync(join(environment.home, ".claude"));
    return files[host].some((file) => existsSync(file) || existsSync(dirname(file)));
  });
}

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function indentOf(text: string): string | number {
  const match = /^\{\r?\n([ \t]+)"/u.exec(text);
  return match?.[1] ?? 2;
}

/** The file with `change` applied, or undefined when it is not a JSON object this code may rewrite. */
function editJson(text: string | undefined, change: (root: Json) => void): string | undefined {
  let root: unknown = {};
  if (text !== undefined && text.trim() !== "") {
    try {
      root = JSON.parse(text);
    } catch {
      return undefined;
    }
  }
  if (!isObject(root)) return undefined;
  change(root);
  return `${JSON.stringify(root, null, text === undefined ? 2 : indentOf(text))}\n`;
}

function setEntry(root: Json, section: string, name: string, entry: unknown): void {
  const existing = root[section];
  const servers: Json = isObject(existing) ? existing : {};
  if (!sameJson(servers[name], entry)) servers[name] = entry;
  root[section] = servers;
}

/**
 * `config.toml` with the `[mcp_servers.<name>]` table set to `table`. Edited as text: the table's lines (and those
 * of its sub-tables) are replaced where they stand, or the table is added at the end; nothing else is re-written, so
 * comments and formatting stay.
 */
export function editToml(text: string | undefined, name: string, table: string): string {
  const header = `[mcp_servers.${name}]`;
  const lines = (text ?? "").split("\n");
  const isHeader = (line: string) => /^\s*\[/u.test(line);
  const own = (line: string) => {
    const trimmed = line.trim();
    return trimmed === header || trimmed.startsWith(`[mcp_servers.${name}.`);
  };
  const start = lines.findIndex((line) => line.trim() === header);
  if (start < 0) {
    let body = text ?? "";
    while (body.endsWith("\n")) body = body.slice(0, -1);
    return body === "" ? table : `${body}\n\n${table}`;
  }
  let end = start + 1;
  while (end < lines.length && (!isHeader(lines[end] ?? "") || own(lines[end] ?? ""))) end += 1;
  // Blank lines before the next table belong to the layout, not to the table being replaced.
  let kept = end;
  while (kept > start + 1 && (lines[kept - 1] ?? "").trim() === "") kept -= 1;
  const after = lines.slice(kept);
  const next = [...lines.slice(0, start), ...table.replace(/\n$/u, "").split("\n"), ...after];
  const out = next.join("\n");
  return out.endsWith("\n") ? out : `${out}\n`;
}

function read(file: string): string | undefined {
  return existsSync(file) ? readFileSync(file, "utf8") : undefined;
}

function write(file: string, text: string, before: string | undefined): void {
  mkdirSync(dirname(file), { recursive: true });
  if (before !== undefined) copyFileSync(file, `${file}.mirabase-backup`);
  // Written beside the file and moved into place, so a host reading it never sees half a file.
  const temporary = `${file}.mirabase-${String(process.pid)}.tmp`;
  writeFileSync(temporary, text, { mode: before === undefined ? 0o600 : statSync(file).mode & 0o777 });
  renameSync(temporary, file);
}

function apply(host: Host, file: string, next: string | undefined, snippet: string, options: InstallOptions, note?: string): InstallStep {
  const before = read(file);
  if (next === undefined) {
    return { host, status: "manual", file, snippet, note: "This file is not plain JSON (comments or a syntax error), so it was left as it is. Add the entry manually." };
  }
  if (before === next) return { host, status: "unchanged", file, ...(note === undefined ? {} : { note }) };
  if (options.dryRun === true) return { host, status: "would-write", file, ...(note === undefined ? {} : { note }) };
  write(file, next, before);
  return { host, status: "written", file, ...(note === undefined ? {} : { note }) };
}

function jsonStep(host: Host, file: string, section: string, entry: unknown, options: InstallOptions, note?: string, more?: (root: Json) => void): InstallStep {
  const name = options.name ?? "mirabase";
  const next = editJson(read(file), (root) => {
    setEntry(root, section, name, entry);
    more?.(root);
  });
  return apply(host, file, next, JSON.stringify({ [section]: { [name]: entry } }, null, 2), options, note);
}

function vscodeStep(file: string, options: InstallOptions): InstallStep {
  const config = vscodeWorkspaceConfig(options);
  const name = options.name ?? "mirabase";
  const input = config.inputs[0];
  return jsonStep("vscode", file, "servers", config.servers[name], options, "VS Code asks for the key the first time the server starts.", (root) => {
    const inputs = Array.isArray(root.inputs) ? (root.inputs as unknown[]) : [];
    if (!inputs.some((item) => isObject(item) && item.id === input?.id)) inputs.push(input);
    root.inputs = inputs;
  });
}

const DESKTOP_NOTE =
  "Claude Desktop does not read your shell's environment: open the file and replace the placeholder in AUTH_HEADER with your key, then restart Claude Desktop.";

function desktopStep(file: string, options: InstallOptions): InstallStep {
  const name = options.name ?? "mirabase";
  const entry = claudeDesktopConfig(options).mcpServers[name] as { env: { AUTH_HEADER: string } } & Json;
  // A key the person already put in is theirs: it is kept, and the rest of the entry is brought up to date.
  const before = read(file);
  let kept: string | undefined;
  try {
    const servers = before === undefined ? undefined : (JSON.parse(before) as Json).mcpServers;
    const existing = isObject(servers) ? servers[name] : undefined;
    const env = isObject(existing) ? existing.env : undefined;
    const header = isObject(env) ? env.AUTH_HEADER : undefined;
    if (typeof header === "string" && header !== entry.env.AUTH_HEADER) kept = header;
  } catch {
    // Reported by jsonStep below.
  }
  const merged = kept === undefined ? entry : { ...entry, env: { ...entry.env, AUTH_HEADER: kept } };
  return jsonStep("claude-desktop", file, "mcpServers", merged, options, kept === undefined ? DESKTOP_NOTE : undefined);
}

function codexStep(file: string, options: InstallOptions): InstallStep {
  const name = options.name ?? "mirabase";
  const table = codexConfigToml(options);
  if (!/^[A-Za-z0-9_-]+$/u.test(name)) {
    return { host: "codex", status: "manual", file, snippet: table, note: "Add this table to the file manually: the name needs quoting." };
  }
  return apply("codex", file, editToml(read(file), name, table), table, options);
}

function userSteps(host: Host, environment: InstallEnvironment, options: InstallOptions): InstallStep[] {
  const files = userFiles(environment)[host];
  const first = files[0] as string;
  const name = options.name ?? "mirabase";
  switch (host) {
    case "claude-code":
      // Its user-level servers live in a state file the program rewrites itself, so that file is left to its own CLI.
      return [
        {
          host,
          status: "manual",
          snippet: claudeCodeCommand({ ...options, scope: "user" }),
          note: "Run this once (your shell fills in the key), or use --project to write .mcp.json here.",
        },
      ];
    case "codex":
      return [codexStep(first, options)];
    case "cursor":
      return [jsonStep(host, first, "mcpServers", cursorServer(options), options)];
    case "windsurf": {
      // Every location that exists is written; with none, the first.
      const present = files.filter((file) => existsSync(file) || existsSync(dirname(file)));
      return (present.length > 0 ? present : [first]).map((file) => jsonStep(host, file, "mcpServers", windsurfServer(options), options));
    }
    case "vscode":
      return [vscodeStep(first, options)];
    case "claude-desktop":
      return [desktopStep(first, options)];
    default:
      return [{ host, status: "skipped", note: `No user-level config is known for ${name}.` }];
  }
}

function projectSteps(host: Host, environment: InstallEnvironment, options: InstallOptions): InstallStep[] {
  const { cwd } = environment;
  const name = options.name ?? "mirabase";
  switch (host) {
    case "claude-code":
      return [jsonStep(host, join(cwd, ".mcp.json"), "mcpServers", claudeCodeProjectConfig(options).mcpServers[name], options)];
    case "codex":
      return [{ ...codexStep(join(cwd, ".codex", "config.toml"), options), note: "Codex reads a project's .codex/config.toml only in a project you have marked as trusted." }];
    case "cursor":
      return [jsonStep(host, join(cwd, ".cursor", "mcp.json"), "mcpServers", cursorServer(options), options)];
    case "vscode":
      return [vscodeStep(join(cwd, ".vscode", "mcp.json"), options)];
    default:
      return [{ host, status: "skipped", note: `${NAMES[host]} has no project-level MCP file.` }];
  }
}

/** Plans (and, unless `dryRun`, makes) the changes. Throws only for options that make no sense, never half-way. */
export function install(environment: InstallEnvironment, options: InstallOptions = {}): InstallStep[] {
  // Checked before anything is written.
  codexConfigToml(options);
  for (const host of options.hosts ?? []) {
    if (!HOSTS.includes(host)) throw new Error(`Unknown host: ${String(host)}. Known: ${HOSTS.join(", ")}.`);
  }
  const hosts = options.hosts ?? detectHosts(environment);
  const steps = options.project === true ? projectSteps : userSteps;
  return hosts.flatMap((host) => steps(host, environment, options));
}
