#!/usr/bin/env node
// Environment-variable reference, generated from source.
//
//   node scripts/quality/env-reference.mjs            # rewrite the reference and .env.example
//   node scripts/quality/env-reference.mjs --check    # exit 1 when either file is stale
//   node scripts/quality/env-reference.mjs --list     # print the variable names, one per line
//
// What counts as a variable: a string literal in runtime source that is shaped like an
// environment-variable name and either (a) starts with one of the project prefixes, or
// (b) is read directly off `process.env` / an `env` object. Scanning literals rather than
// `process.env.X` is deliberate: most configuration is parsed from tables such as
// `["MIRABASE_DEVELOPER_READ_RPM", 600]`, where the name never sits next to `process.env`.
//
// Descriptions (and defaults the detector cannot see) are the only hand-written part.
// They live in `docs/environment-variables.json`.
// `scripts/quality/env-reference.test.mjs` fails when a variable appears in source without
// being in the generated reference, and when a variable has no description unless it is on
// the shrinking `undescribed` list in that same JSON file.

import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const ROOT = fileURLToPath(new URL('../../', import.meta.url))
export const REFERENCE_PATH = 'docs/environment-variables.md'
export const EXAMPLE_PATH = '.env.example'
export const DESCRIPTIONS_PATH = 'docs/environment-variables.json'

/** Runtime source trees. Test files and test infrastructure are scanned separately. */
const RUNTIME_ROOTS = [
  'apps/mirabase-engine/src',
  // Only `packages/<name>/src`: other tests create scratch directories next to it while they run.
  ...readdirSync(join(ROOT, 'packages'), { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => `packages/${entry.name}/src`).sort(),
]
const PREFIXES = ['MIRABASE_', 'LLM_', 'DASHSCOPE_', 'JINA_', 'QDRANT_', 'TAVILY_', 'OPENAI_', 'ANTHROPIC_', 'AWS_']
const NAME = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/
const LITERAL = /(["'`])([A-Z][A-Z0-9_]{2,})\1/g
const PROCESS_READ = /process\.env(?:\.([A-Z][A-Z0-9_]{2,})\b|\[\s*["']([A-Z][A-Z0-9_]{2,})["']\s*\])/g
const DIRECT_READ = /(?:process\.env|\benv|\benvironment)(?:\.([A-Z][A-Z0-9_]{2,})\b|\[\s*["']([A-Z][A-Z0-9_]{2,})["']\s*\])/g

/**
 * Literals that match the shape but are not environment variables. Each needs a reason;
 * a stale entry (no longer in source) fails the test so this list cannot rot.
 */
export const NOT_ENVIRONMENT = {
  FIRECRAWL_API_KEY: 'retired provider key; tests only delete it to prove it is ignored',
}

/**
 * Names assembled at run time, which no literal scan can see. Each entry collects the suffixes from the
 * template literals in one file and expands them with every prefix the code builds:
 *
 * - `adapters/llm-protocol.ts` reads one endpoint block per prefix through `${prefix}SUFFIX`: the shared
 *   `LLM_` and `LLM_FALLBACK_`, one pair per role (`rolePrefix`: `LLM_ANSWER_`, `LLM_ANSWER_FALLBACK_`, …), and the context
 *   planner's `LLM_PLAN_` (no fallback block).
 * - `adapters/llm.ts` picks a role's implementation from `MIRABASE_LLM_${role.toUpperCase()}`.
 * - `adapters/rerank.ts` reads the self-hosted reranker's key and batch through `${variablePrefix}_SUFFIX`,
 *   for `MIRABASE_RERANK` and `MIRABASE_RERANK_FALLBACK`.
 *
 * Only the first two prefixes were expanded, so 59 names were missing from the reference.
 */
const LLM_ROLE_PREFIXES = ['ANSWER', 'DISTILL', 'CLASSIFY'].flatMap((role) => [`LLM_${role}_`, `LLM_${role}_FALLBACK_`])
const COMPOSED = [
  { file: 'apps/mirabase-engine/src/adapters/llm-protocol.ts', template: /\$\{prefix\}([A-Z][A-Z0-9_]+)/g, prefixes: ['LLM_', 'LLM_FALLBACK_', ...LLM_ROLE_PREFIXES, 'LLM_PLAN_'] },
  { file: 'apps/mirabase-engine/src/adapters/llm.ts', template: /`MIRABASE_LLM_\$\{role\.toUpperCase\(\)\}()`/g, prefixes: ['MIRABASE_LLM_ANSWER', 'MIRABASE_LLM_DISTILL', 'MIRABASE_LLM_CLASSIFY'] },
  { file: 'apps/mirabase-engine/src/adapters/rerank.ts', template: /\$\{variablePrefix\}(_[A-Z][A-Z0-9_]+)/g, prefixes: ['MIRABASE_RERANK', 'MIRABASE_RERANK_FALLBACK'] },
]

const SECRET = /(?:^|_)(?:KEY|SECRET|TOKEN|PASSWORD|CREDENTIALS?)(?:_|$)|DATABASE_URL$|_PG_URL$/
const NOT_SECRET = /_KEY_PREFIX$|_KID_PREFIX$|_SITE_KEY$|_SECRETS_STDIN$|_CACHE_KEY|_SIGNED_BY$/

function walk(dir, out = []) {
  let entries
  try {
    entries = readdirSync(join(ROOT, dir), { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'generated' || entry.name.startsWith('.')) continue
    const path = `${dir}/${entry.name}`
    if (entry.isDirectory()) walk(path, out)
    else if (/\.(?:ts|tsx|mts|mjs|js)$/.test(entry.name) && !entry.name.endsWith('.d.ts')) out.push(path)
  }
  return out
}

/** Names that only appear in comments are history, not configuration. */
function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:"'`\\])\/\/.*$/gm, '$1')
}

function isTestFile(path) {
  return /\.(?:test|spec|eval)\.[cm]?[jt]sx?$/.test(path)
    || /(?:^|\/)(?:testing|tests|test|fixtures|contract-tests|__tests__)\//.test(path)
    || /-test-support\.[jt]s$/.test(path)
}

function area(path) {
  const parts = path.split('/')
  if (parts[0] === 'packages') return `packages/${parts[1]}`
  if (parts[0] === 'apps' && parts[2] === 'src') return parts.length > 4 ? `${parts[1].replace('mirabase-', '')}/${parts[3]}` : parts[1].replace('mirabase-', '')
  return parts.slice(0, 2).join('/')
}

function literalValue(text) {
  const value = text.trim()
  if (/^-?\d[\d_]*(?:\.\d+)?$/.test(value)) return value.replaceAll('_', '')
  if (/^(?:true|false)$/.test(value)) return value
  const quoted = /^(["'])([^"'`$\\]*)\1$/.exec(value)
  // An empty string is "unset", and a name-shaped string is the next variable in a list.
  if (!quoted || quoted[2] === '' || NAME.test(quoted[2])) return undefined
  return JSON.stringify(quoted[2])
}

/** Best-effort default detection for the three shapes this codebase uses. */
function detectDefault(source, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const shapes = [
    // ["NAME", 600]  — settings tables
    new RegExp(`\\[\\s*["']${escaped}["']\\s*,\\s*([^,\\]\\n]+?)\\s*[,\\]]`),
    // env["NAME"] ?? "x"   /   env.NAME || "x"   (optionally through ?.trim())
    new RegExp(`(?:\\[\\s*["']${escaped}["']\\s*\\]|\\.${escaped}\\b)(?:\\?\\.trim\\(\\))?\\s*(?:\\?\\?|\\|\\|)\\s*([^\\n,;)]+)`),
    // helper(env, "NAME", 600)  /  helper("NAME", 600)
    new RegExp(`\\(\\s*(?:\\w+\\s*,\\s*)?["']${escaped}["']\\s*,\\s*([^,)\\n]+?)\\s*[,)]`),
  ]
  for (const shape of shapes) {
    const match = shape.exec(source)
    const value = match ? literalValue(match[1]) : undefined
    if (value !== undefined) return value
  }
  return undefined
}

export function scan() {
  const variables = new Map()
  const excluded = new Set()
  const note = (name, path, source, test) => {
    if (!NAME.test(name)) return
    if (Object.hasOwn(NOT_ENVIRONMENT, name)) {
      excluded.add(name)
      return
    }
    let record = variables.get(name)
    if (!record) {
      record = { name, files: new Set(), testFiles: new Set(), defaults: new Set() }
      variables.set(name, record)
    }
    ;(test ? record.testFiles : record.files).add(path)
    if (!test) {
      const value = detectDefault(source, name)
      if (value !== undefined) record.defaults.add(value)
    }
  }
  for (const root of RUNTIME_ROOTS) {
    for (const path of walk(root)) {
      const source = stripComments(readFileSync(join(ROOT, path), 'utf8'))
      const test = isTestFile(path)
      if (test) {
        // Tests mention runtime names all the time (stubs, assertions). Only a direct
        // `process.env` read makes a name a test-only variable.
        for (const match of source.matchAll(PROCESS_READ)) note(match[1] ?? match[2], path, source, true)
        continue
      }
      for (const match of source.matchAll(LITERAL)) {
        if (PREFIXES.some((prefix) => match[2].startsWith(prefix))) note(match[2], path, source, false)
      }
      for (const match of source.matchAll(DIRECT_READ)) note(match[1] ?? match[2], path, source, false)
      for (const composed of COMPOSED) {
        if (composed.file !== path) continue
        for (const match of source.matchAll(composed.template)) {
          for (const prefix of composed.prefixes) note(`${prefix}${match[1]}`, path, source, test)
        }
      }
    }
  }
  const runtime = []
  const testOnly = []
  for (const record of [...variables.values()].sort((a, b) => a.name.localeCompare(b.name))) {
    const entry = {
      name: record.name,
      files: [...(record.files.size > 0 ? record.files : record.testFiles)].sort(),
      defaults: [...record.defaults].sort(),
      secret: SECRET.test(record.name) && !NOT_SECRET.test(record.name),
    }
    entry.area = area(entry.files[0])
    if (record.files.size > 0) runtime.push(entry)
    else testOnly.push(entry)
  }
  return { runtime, testOnly, excluded: [...excluded].sort() }
}

export function loadCurated() {
  const parsed = JSON.parse(readFileSync(join(ROOT, DESCRIPTIONS_PATH), 'utf8'))
  return { curated: parsed.variables ?? {}, undescribed: parsed.undescribed ?? [], hostedOnly: parsed.hostedOnly ?? [] }
}

/** Heading and lead of the section that lists `hostedOnly`: settings the source reads for features only Mirabase Cloud has. */
const HOSTED_HEADING = 'Mirabase Cloud only'
const HOSTED_LEAD = 'The source reads these for features only the hosted service has: the console, sign-up and account approval, teams, '
  + 'free-plan quotas, prepaid tokens and MCP OAuth. A self-hosted deployment leaves them unset; the console, prepaid-token '
  + 'and MCP OAuth switches stop the open build at startup.'


function cell(text) {
  return text.replaceAll('|', '\\|').replaceAll('\n', ' ')
}

function fileList(files) {
  const shown = files.slice(0, 3).map((file) => `\`${file.replace('apps/mirabase-engine/', '')}\``)
  return files.length > 3 ? `${shown.join(', ')} +${files.length - 3}` : shown.join(', ')
}

/**
 * The curated file may pin a default (`"default": "600"`) or state that there is none
 * (`"default": null`) when the detector cannot see it or sees a look-alike. Otherwise the
 * detected literals are shown.
 */
function defaultOf(entry, curated) {
  const pinned = curated[entry.name]
  if (pinned && Object.hasOwn(pinned, 'default')) return pinned.default === null ? [] : [String(pinned.default)]
  return entry.defaults
}

function table(entries, curated) {
  const lines = ['| Variable | Default | Secret | Description | Read in |', '|---|---|---|---|---|']
  for (const entry of entries) {
    const fallback = defaultOf(entry, curated).map((value) => `\`${value}\``).join(' / ')
    lines.push(`| \`${entry.name}\` | ${cell(fallback)} | ${entry.secret ? 'yes' : ''} | ${cell(curated[entry.name]?.description ?? '')} | ${fileList(entry.files)} |`)
  }
  return lines
}

export function renderReference(result, curated, hostedOnly = []) {
  const hosted = new Set(hostedOnly)
  const groups = new Map()
  for (const entry of result.runtime.filter((candidate) => !hosted.has(candidate.name))) {
    const key = entry.area
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(entry)
  }
  const described = result.runtime.filter((entry) => curated[entry.name]?.description).length
  const lines = [
    '# Environment variables',
    '',
    '<!-- GENERATED by scripts/quality/env-reference.mjs. Do not edit by hand. -->',
    '<!-- Descriptions come from docs/environment-variables.json; everything else is read from source. -->',
    '',
    `Every environment variable the runtime source reads: **${result.runtime.length}** variables`
      + ` (${described} with a description), plus ${result.testOnly.length} that only tests read.`,
    '',
    '- **Default** is the literal fallback in code: pinned in `docs/environment-variables.json` where the detector cannot see it,',
    '  otherwise detected from the read site. Empty means the variable is required, optional with no fallback, or computed.',
    '  The code is the source of truth.',
    '- **Secret** is inferred from the name. Secret values must come from a secret store, never from a committed file.',
    '- **Read in** lists up to three source files; paths are relative to `apps/mirabase-engine/` unless they start with `apps/` or `packages/`.',
    '- Variables are grouped by the source directory that reads them first (alphabetically), which is roughly "which subsystem owns it".',
    '',
    'To regenerate after adding or removing a variable: `pnpm env:reference`. CI fails while this file is stale (`node scripts/quality/env-reference.mjs --check`).',
    '',
  ]
  for (const key of [...groups.keys()].sort()) {
    lines.push(`## ${key}`, '', ...table(groups.get(key), curated), '')
  }
  const hostedEntries = result.runtime.filter((candidate) => hosted.has(candidate.name))
  if (hostedEntries.length > 0) lines.push(`## ${HOSTED_HEADING}`, '', HOSTED_LEAD, '', ...table(hostedEntries, curated), '')
  lines.push('## Test-only variables', '', 'Read only by test files and test infrastructure. Never set these in a deployment.', '', ...table(result.testOnly, curated), '')
  return `${lines.join('\n')}`
}

/**
 * A default the template can show after "=": only a literal that works when the line is uncommented as it is. A
 * default written as prose ("2, or MIRABASE_LLM_BACKGROUND_RPM / 20") or as another variable's name is left out here and
 * shown in the reference table only.
 */
function exampleValue(value) {
  const literal = value.replace(/^"(.*)"$/, '$1')
  if (/\s/.test(literal) || (!value.startsWith('"') && NAME.test(literal))) return ''
  return literal
}

export function renderExample(result, curated, hostedOnly = []) {
  const hosted = new Set(hostedOnly)
  const lines = [
    '# Mirabase engine: environment template.',
    '#',
    '# GENERATED by scripts/quality/env-reference.mjs from the source. Do not edit by hand;',
    '# run `pnpm env:reference`. Full table: docs/environment-variables.md',
    '#',
    '# Every variable is commented out. Uncomment what you need. A value shown after "=" is the',
    '# default detected in code; an empty value means there is no literal default.',
    '# Lines marked [secret] must be supplied by a secret store. Never commit real values.',
    '',
  ]
  let current
  const ordered = [...result.runtime].sort((a, b) => a.area.localeCompare(b.area) || a.name.localeCompare(b.name))
  // Mirabase Cloud settings go last, under their own heading, so the template reads as the open build's.
  for (const entry of [...ordered.filter((e) => !hosted.has(e.name)), ...ordered.filter((e) => hosted.has(e.name))]) {
    const area = hosted.has(entry.name) ? `${HOSTED_HEADING}: leave unset when self-hosting` : entry.area
    if (area !== current) {
      current = area
      lines.push(`# ---- ${current} ----`)
    }
    const description = curated[entry.name]?.description
    if (description) lines.push(`# ${description}`)
    const defaults = defaultOf(entry, curated)
    const value = entry.secret || defaults.length !== 1 ? '' : exampleValue(defaults[0])
    lines.push(`# ${entry.name}=${value}${entry.secret ? '   # [secret]' : ''}`, '')
  }
  return lines.join('\n')
}

export function generate() {
  const result = scan()
  const { curated, undescribed, hostedOnly } = loadCurated()
  return {
    result, curated, undescribed, hostedOnly,
    reference: renderReference(result, curated, hostedOnly), example: renderExample(result, curated, hostedOnly),
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const output = generate()
  if (process.argv.includes('--list')) {
    for (const entry of output.result.runtime) console.log(entry.name)
  } else if (process.argv.includes('--check')) {
    const stale = [[REFERENCE_PATH, output.reference], [EXAMPLE_PATH, output.example]]
      .filter(([path, expected]) => {
        try {
          return readFileSync(join(ROOT, path), 'utf8') !== expected
        } catch {
          return true
        }
      })
      .map(([path]) => path)
    if (stale.length > 0) {
      console.error(`Stale: ${stale.join(', ')}. Run \`pnpm env:reference\` and commit the result.`)
      process.exit(1)
    }
    console.log(`Environment reference is current (${output.result.runtime.length} runtime variables).`)
  } else {
    writeFileSync(join(ROOT, REFERENCE_PATH), output.reference)
    writeFileSync(join(ROOT, EXAMPLE_PATH), output.example)
    console.log(`Wrote ${REFERENCE_PATH} and ${EXAMPLE_PATH}: ${output.result.runtime.length} runtime, ${output.result.testOnly.length} test-only.`)
  }
}
