/**
 * Where a LangGraph item lives in a Mirabase Space: `<root>/<label>/.../<key>.json`.
 *
 * Mirabase compares names case-insensitively (NFKC and case folding); LangGraph's labels and keys are case-sensitive.
 * So every name is encoded: `a`–`z`, `0`–`9`, `-` and `_` stay, every other UTF-8 byte becomes `%XX` (uppercase hex).
 * Two different labels never encode to names Mirabase would treat as the same, and the encoding reads back, which is
 * how `listNamespaces` works. The Python store (`mirabase-langgraph`) uses the same layout;
 * `integrations/testing/langgraph-paths.json` pins it.
 *
 * A key whose encoded name passes Mirabase's 255-byte limit for a name is stored as `~<sha256 prefix>.json`; the file
 * still records the exact key, and `get` checks it. A namespace label that long is refused.
 */
import { createHash } from "node:crypto";

export const DEFAULT_ROOT = "/langgraph";
export const SUFFIX = ".json";
const NAME_MAX_BYTES = 255;
const HEX = "0123456789ABCDEF";

/** A namespace or key that cannot become a Mirabase path. */
export class PathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PathError";
  }
}

function kept(byte: number): boolean {
  return (byte >= 0x61 && byte <= 0x7a) || (byte >= 0x30 && byte <= 0x39) || byte === 0x2d || byte === 0x5f;
}

export function encode(text: string): string {
  let out = "";
  for (const byte of new TextEncoder().encode(text)) {
    out += kept(byte) ? String.fromCharCode(byte) : `%${HEX[byte >> 4]}${HEX[byte & 15]}`;
  }
  return out;
}

/** The label an encoded name came from, or `undefined` when the name is not one this store writes. */
export function decode(name: string): string | undefined {
  const bytes: number[] = [];
  for (let index = 0; index < name.length; ) {
    const char = name[index] ?? "";
    if (char === "%") {
      const pair = name.slice(index + 1, index + 3);
      if (!/^[0-9A-Fa-f]{2}$/u.test(pair)) return undefined;
      bytes.push(Number.parseInt(pair, 16));
      index += 3;
      continue;
    }
    // Mirabase may report a name in another case; the encoding has no uppercase letters outside escapes.
    const code = char.toLowerCase().charCodeAt(0);
    if (char.length !== 1 || !kept(code)) return undefined;
    bytes.push(code);
    index += 1;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array(bytes));
  } catch {
    return undefined;
  }
}

export function checkRoot(root: string): string {
  if (!root.startsWith("/") || root.endsWith("/") || root.includes("//")) {
    throw new PathError(`root must be an absolute Mirabase path without a trailing slash, got ${JSON.stringify(root)}`);
  }
  return root;
}

export function namespaceDir(root: string, namespace: readonly string[]): string {
  const parts = [root];
  for (const label of namespace) {
    const name = encode(label);
    if (name.length > NAME_MAX_BYTES) {
      throw new PathError(`namespace label ${JSON.stringify(label.slice(0, 40))}... is too long: ${name.length} bytes encoded, Mirabase takes 255`);
    }
    parts.push(name);
  }
  return parts.join("/");
}

export function keyName(key: string): string {
  if (key === "") throw new PathError("key cannot be empty");
  const name = encode(key) + SUFFIX;
  if (name.length <= NAME_MAX_BYTES) return name;
  return `~${createHash("sha256").update(key, "utf8").digest("hex").slice(0, 40)}${SUFFIX}`;
}

export function itemPath(root: string, namespace: readonly string[], key: string): string {
  return `${namespaceDir(root, namespace)}/${keyName(key)}`;
}

/** The namespace of an item file under `root`, or `undefined` when `path` is not one this store wrote. */
export function namespaceOf(root: string, path: string): string[] | undefined {
  const prefix = `${root}/`;
  if (!path.toLowerCase().startsWith(prefix.toLowerCase()) || !path.endsWith(SUFFIX)) return undefined;
  const segments = path.slice(prefix.length).split("/");
  if (segments.length < 2) return undefined;
  const labels = segments.slice(0, -1).map(decode);
  if (labels.some((label) => label === undefined || label === "")) return undefined;
  return labels as string[];
}
