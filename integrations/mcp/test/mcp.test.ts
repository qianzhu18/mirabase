import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";

import {
  claudeCodeCommand,
  claudeCodeProjectConfig,
  claudeDesktopConfig,
  codexAddCommand,
  codexConfigToml,
  cursorInstallLink,
  HOSTS,
  hostFiles,
  installAssets,
  vscodeAddCommand,
  vscodeInstallLink,
  vscodeWorkspaceConfig,
  windsurfServer,
  writeConfigs,
} from "../src/index.js";

describe("Cursor", () => {
  test("the deeplink carries the server object, base64, without a key", () => {
    const link = new URL(cursorInstallLink());
    expect(`${link.protocol}//${link.host}${link.pathname}`).toBe("cursor://anysphere.cursor-deeplink/mcp/install");
    expect(link.searchParams.get("name")).toBe("mirabase");
    const config = JSON.parse(Buffer.from(link.searchParams.get("config") ?? "", "base64").toString("utf8"));
    expect(config).toEqual({
      url: "https://api.mirabase.io/mcp/lean",
      headers: { Authorization: "Bearer ${env:MIRABASE_API_KEY}" },
    });
  });
});

describe("VS Code", () => {
  test("the install link is URL-encoded JSON with the name and an http server", () => {
    const link = vscodeInstallLink({ url: "http://127.0.0.1:4379/mcp" });
    expect(link.startsWith("vscode:mcp/install?")).toBe(true);
    expect(JSON.parse(decodeURIComponent(link.slice("vscode:mcp/install?".length)))).toEqual({
      name: "mirabase",
      type: "http",
      url: "http://127.0.0.1:4379/mcp",
      headers: { Authorization: "Bearer ${env:MIRABASE_API_KEY}" },
    });
    expect(vscodeInstallLink({ insiders: true }).startsWith("vscode-insiders:mcp/install?")).toBe(true);
    expect(vscodeAddCommand()).toBe(
      `code --add-mcp '{"name":"mirabase","type":"http","url":"https://api.mirabase.io/mcp/lean","headers":{"Authorization":"Bearer \${env:MIRABASE_API_KEY}"}}'`,
    );
  });

  test("the workspace file asks for the key once, as a password", () => {
    const config = vscodeWorkspaceConfig();
    expect(config.inputs[0]).toMatchObject({ type: "promptString", password: true });
    expect(config.servers.mirabase?.headers.Authorization).toBe("Bearer ${input:mirabase-api-key}");
  });
});

describe("Claude", () => {
  test("Claude Code: the CLI command and the .mcp.json entry", () => {
    expect(claudeCodeCommand({ scope: "user" })).toBe(
      'claude mcp add --transport http --scope user mirabase https://api.mirabase.io/mcp/lean --header "Authorization: Bearer $MIRABASE_API_KEY"',
    );
    expect(claudeCodeProjectConfig().mcpServers.mirabase).toEqual({
      type: "http",
      url: "https://api.mirabase.io/mcp/lean",
      headers: { Authorization: "Bearer ${MIRABASE_API_KEY}" },
    });
  });

  test("Claude Desktop goes through a pinned mcp-remote, with --allow-http only for a local URL", () => {
    const remote = claudeDesktopConfig().mcpServers.mirabase;
    expect(remote?.args).toEqual(["-y", "mcp-remote@0.16.6", "https://api.mirabase.io/mcp/lean", "--header", "Authorization:${AUTH_HEADER}"]);
    expect(claudeDesktopConfig({ url: "http://127.0.0.1:4379/mcp" }).mcpServers.mirabase?.args).toContain("--allow-http");
  });
});

test("refuses a plain-http remote URL and odd names", () => {
  expect(() => cursorInstallLink({ url: "http://api.example.com/mcp" })).toThrow(/https/u);
  expect(() => cursorInstallLink({ name: "a b" })).toThrow(/name/u);
  expect(() => cursorInstallLink({ keyEnv: "$(rm -rf /)" })).toThrow(/environment/u);
});

// The URL went into the shell commands unquoted, and a user name or password in it was kept.
test("the shell reads each command's URL and JSON as one word, whatever they contain", () => {
  const words = (command: string, prefix: string) =>
    execFileSync("sh", ["-c", `printf '%s\\n' ${command.slice(prefix.length)}`], { encoding: "utf8", env: { MIRABASE_API_KEY: "k" } })
      .trimEnd()
      .split("\n");
  // Harmless if it ever ran: it only prints.
  const url = "https://api.example.com/mcp;echo${IFS}injected|cat;#?q='$(echo injected)'";
  expect(words(claudeCodeCommand({ url }), "claude mcp add ")).toEqual(["--transport", "http", "mirabase", url, "--header", "Authorization: Bearer k"]);
  const added = words(vscodeAddCommand({ url }), "code --add-mcp ");
  expect(added).toHaveLength(1);
  expect(JSON.parse(added[0] as string)).toMatchObject({ name: "mirabase", url });
  // The commands for the hosted API read as before.
  expect(claudeCodeCommand()).toBe('claude mcp add --transport http mirabase https://api.mirabase.io/mcp/lean --header "Authorization: Bearer $MIRABASE_API_KEY"');
  expect(() => cursorInstallLink({ url: "https://user:pw@api.example.com/mcp" })).toThrow(/user name or password/u);
});

test("no asset contains anything that looks like a key", () => {
  expect(JSON.stringify(installAssets())).not.toMatch(/mb_(live|test)_/u);
});

describe("Codex and Windsurf", () => {
  test("Codex: a TOML table that names the variable, and the same as a command", () => {
    expect(codexConfigToml()).toBe('[mcp_servers.mirabase]\nurl = "https://api.mirabase.io/mcp/lean"\nbearer_token_env_var = "MIRABASE_API_KEY"\n');
    expect(codexAddCommand()).toBe("codex mcp add mirabase --url https://api.mirabase.io/mcp/lean --bearer-token-env-var MIRABASE_API_KEY");
  });

  test("Windsurf: serverUrl with the key from the environment", () => {
    expect(windsurfServer()).toEqual({ serverUrl: "https://api.mirabase.io/mcp/lean", headers: { Authorization: "Bearer ${env:MIRABASE_API_KEY}" } });
  });
});

describe("lean by default, full on request", () => {
  test("tools and apiUrl choose the endpoint; url spells it out", () => {
    expect(claudeCodeProjectConfig().mcpServers.mirabase?.url).toBe("https://api.mirabase.io/mcp/lean");
    expect(claudeCodeProjectConfig({ tools: "full" }).mcpServers.mirabase?.url).toBe("https://api.mirabase.io/mcp");
    expect(claudeCodeProjectConfig({ apiUrl: "http://127.0.0.1:4379/" }).mcpServers.mirabase?.url).toBe("http://127.0.0.1:4379/mcp/lean");
    expect(claudeCodeProjectConfig({ url: "https://api.mirabase.io/mcp?toolsets=core" }).mcpServers.mirabase?.url).toBe("https://api.mirabase.io/mcp?toolsets=core");
    expect(() => claudeCodeProjectConfig({ tools: "tiny" as "lean" })).toThrow(/lean/u);
  });
});

test("the committed hosts/ files match what the code generates, and every host has a README", () => {
  const dir = mkdtempSync(join(tmpdir(), "mirabase-mcp-"));
  writeConfigs(dir);
  const committed = fileURLToPath(new URL("../hosts", import.meta.url));
  expect(readdirSync(dir).sort()).toEqual([...HOSTS].sort());
  for (const [host, files] of Object.entries(hostFiles())) {
    for (const file of Object.keys(files)) {
      expect(readFileSync(join(committed, host, file), "utf8"), `${host}/${file}`).toBe(readFileSync(join(dir, host, file), "utf8"));
    }
    const readme = readFileSync(join(committed, host, "README.md"), "utf8");
    // Each README names its files and says how to get the full tool list.
    for (const file of Object.keys(files)) expect(readme, `${host}/README.md mentions ${file}`).toContain(file);
    expect(readme).toContain("/mcp/lean");
    expect(readme).not.toMatch(/mb_(live|test)_/u);
  }
});
