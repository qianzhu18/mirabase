// Writes the MCP config for Claude Code (.mcp.json), Cursor (.cursor/mcp.json) and VS Code (.vscode/mcp.json) in
// this folder, for the API in MIRABASE_API_URL, and prints the one-click links. No file contains the key: Claude
// Code and Cursor read MIRABASE_API_KEY from your environment, VS Code asks for it once.
import { mkdirSync, writeFileSync } from "node:fs";
import { installAssets } from "@mirabase/mcp";

const url = `${(process.env.MIRABASE_API_URL ?? "https://api.mirabase.io").replace(/\/$/u, "")}/mcp`;
const assets = installAssets({ url });
const write = (path, value) => {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
  console.log(`wrote ${path}`);
};
write(".mcp.json", assets.claudeCode.projectConfig);
mkdirSync(".cursor", { recursive: true });
write(".cursor/mcp.json", assets.cursor.config);
mkdirSync(".vscode", { recursive: true });
write(".vscode/mcp.json", assets.vscode.workspaceConfig);
console.log(`\nClaude Code, for every project:\n  ${assets.claudeCode.command.replace("--transport http", "--transport http --scope user")}`);
console.log(`Cursor, one click:\n  ${assets.cursor.link}`);
console.log(`VS Code, one click:\n  ${assets.vscode.link}`);
console.log(`Claude Desktop (claude_desktop_config.json):\n${JSON.stringify(assets.claudeDesktop.config, null, 2)}`);
