/**
 * Index lines for skills. Only the name and a one-line description enter the context; the caller reads the text by
 * path. The text comes from a file and is caller data, not instructions. Its length is capped because the index gets
 * only a few percent of the budget.
 */

const FRONTMATTER = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/u
const DESCRIPTION_MAX_CHARS = 240

export type SkillSummary = { readonly name: string; readonly description: string }

function unquoted(value: string): string {
  const trimmed = value.trim()
  const quoted = /^(["'])(.*)\1$/u.exec(trimmed)
  return quoted?.[2] ?? trimmed
}

function frontmatterField(block: string, key: string): string | undefined {
  for (const line of block.split(/\r?\n/u)) {
    const separator = line.indexOf(":")
    if (separator > 0 && line.slice(0, separator).trim().toLowerCase() === key) {
      const value = unquoted(line.slice(separator + 1))
      return value === "" ? undefined : value
    }
  }
  return undefined
}

function firstLine(body: string): string {
  return body.split(/\r?\n/u).map((line) => line.trim()).find((line) => line !== "" && !line.startsWith("#")) ?? ""
}

/**
 * Reads only top-level `key: value` pairs; malformed frontmatter is treated as absent. `directoryName` is the name in
 * the path, used when the file has no `name`.
 */
export function summarizeSkill(content: string, directoryName: string): SkillSummary {
  const match = FRONTMATTER.exec(content)
  const block = match?.[1] ?? ""
  const body = match === null ? content : content.slice(match[0].length)
  const description = frontmatterField(block, "description") ?? firstLine(body)
  return {
    name: frontmatterField(block, "name") ?? directoryName,
    description: Array.from(description).slice(0, DESCRIPTION_MAX_CHARS).join(""),
  }
}
