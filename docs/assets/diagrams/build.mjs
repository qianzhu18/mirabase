#!/usr/bin/env node
// Builds the three hand-drawn diagrams of the README and docs/architecture.md, each in a light and a dark variant:
//
//   node docs/assets/diagrams/build.mjs      # writes docs/assets/{layers,core-loop,overview}-{light,dark}.svg
//
// One visual language for both (and for the architecture figure on mirabase.io): dashed group frames with a small
// capital label, parts drawn as a title and one line under it, solid connectors for the request path, dashed for
// background work, and one accent for the part a diagram is about. Positions are written out by hand so that nothing
// overlaps and no connector crosses another; check the result in a browser at phone width after any change.
import { writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const OUT = join(dirname(fileURLToPath(import.meta.url)), "..")

const THEMES = {
  light: {
    bg: "#f4f4f1", node: "#fbfbf9", text: "#141414", muted: "#55555b", line: "#b6b6b1", frame: "#85858a",
    accentFill: "#e3e7ee", accent: "#27486f", flow: "#27486f",
  },
  dark: {
    bg: "#111112", node: "#1d1d20", text: "#ececea", muted: "#a4a4aa", line: "#47474d", frame: "#7c7c82",
    accentFill: "#1e2938", accent: "#9ec0ea", flow: "#9ec0ea",
  },
}
const MONO = "ui-monospace, SFMono-Regular, Menlo, Consolas, 'Liberation Mono', monospace"
const esc = (text) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")

const DEFAULT_FONT = { zone: 12, label: 12, title: 15, sub: 12.5, legend: 12 }

function svg(spec, theme) {
  const t = THEMES[theme]
  const f = { ...DEFAULT_FONT, ...spec.font }
  const parts = []
  parts.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${spec.width}" height="${spec.height}" viewBox="0 0 ${spec.width} ${spec.height}" role="img" aria-labelledby="title desc" font-family="${MONO}">`)
  parts.push(`<title id="title">${esc(spec.title)}</title><desc id="desc">${esc(spec.desc)}</desc>`)
  parts.push(`<defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0 L10 5 L0 10 z" fill="${t.flow}"/></marker></defs>`)
  parts.push(`<rect width="100%" height="100%" fill="${t.bg}"/>`)
  for (const zone of spec.zones) {
    parts.push(`<rect x="${zone.x}" y="${zone.y}" width="${zone.w}" height="${zone.h}" fill="none" stroke="${t.frame}" stroke-width="1" stroke-dasharray="3 5"/>`)
    parts.push(`<text x="${zone.x + 12}" y="${zone.y + 18}" fill="${t.muted}" font-size="${f.zone}" letter-spacing="1">${esc(zone.label)}</text>`)
  }
  for (const edge of spec.edges) {
    const d = edge.points.map(([x, y], index) => `${index === 0 ? "M" : "L"}${x} ${y}`).join(" ")
    const dash = edge.background ? ` stroke-dasharray="6 5"` : ""
    parts.push(`<path d="${d}" fill="none" stroke="${t.flow}" stroke-width="1.6"${dash}${edge.arrowless ? "" : ` marker-end="url(#arrow)"`}/>`)
    if (edge.label) {
      const [lx, ly] = edge.labelAt
      const turn = edge.labelRotate ? ` transform="rotate(${edge.labelRotate} ${lx} ${ly})" text-anchor="middle"` : ""
      parts.push(`<text x="${lx}" y="${ly}" fill="${t.muted}" font-size="${f.label}"${turn}>${esc(edge.label)}</text>`)
    }
  }
  for (const node of spec.nodes) {
    const accent = node.accent === true
    parts.push(`<rect x="${node.x}" y="${node.y}" width="${node.w}" height="${node.h}" fill="${accent ? t.accentFill : t.node}" stroke="${accent ? t.accent : t.line}" stroke-width="${accent ? 1.6 : 1}"/>`)
    const pad = spec.pad ?? 12
    const titleY = node.sub ? node.y + node.h / 2 - f.sub * 0.3 : node.y + node.h / 2 + f.title * 0.33
    parts.push(`<text x="${node.x + pad}" y="${titleY}" fill="${t.text}" font-size="${f.title}" font-weight="600">${esc(node.title)}</text>`)
    if (node.tag) parts.push(`<text x="${node.x + node.w - pad}" y="${titleY}" fill="${t.muted}" font-size="${f.zone}" letter-spacing="1" text-anchor="end">${esc(node.tag)}</text>`)
    if (node.sub) parts.push(`<text x="${node.x + pad}" y="${node.y + node.h / 2 + f.sub * 1.25}" fill="${accent ? t.text : t.muted}" font-size="${f.sub}">${esc(node.sub)}</text>`)
  }
  let lx = spec.legend.x
  const ly = spec.legend.y
  parts.push(`<path d="M${lx} ${ly} L${lx + 34} ${ly}" stroke="${t.flow}" stroke-width="1.6" marker-end="url(#arrow)"/>`)
  parts.push(`<text x="${lx + 44}" y="${ly + 4}" fill="${t.muted}" font-size="${f.legend}">${esc(spec.legend.request ?? "request")}</text>`)
  lx += spec.legend.step?.[0] ?? 120
  parts.push(`<path d="M${lx} ${ly} L${lx + 34} ${ly}" stroke="${t.flow}" stroke-width="1.6" stroke-dasharray="6 5" marker-end="url(#arrow)"/>`)
  parts.push(`<text x="${lx + 44}" y="${ly + 4}" fill="${t.muted}" font-size="${f.legend}">${esc(spec.legend.background ?? "background")}</text>`)
  lx += spec.legend.step?.[1] ?? 140
  parts.push(`<rect x="${lx}" y="${ly - 7}" width="14" height="14" fill="${t.accentFill}" stroke="${t.accent}" stroke-width="1.6"/>`)
  parts.push(`<text x="${lx + 22}" y="${ly + 4}" fill="${t.muted}" font-size="${f.legend}">${esc(spec.legend.accent)}</text>`)
  parts.push("</svg>\n")
  return parts.join("\n")
}

// Two columns: left nodes at x=40, right at x=380, each 300 wide.
const L = 40
const R = 380
const W = 300
const H = 58
const node = (x, y, title, sub, extra = {}) => ({ x, y, w: W, h: H, title, sub, ...extra })
const mid = (n) => n.x + n.w / 2

const write = node(L, 84, "Write a file", "PUT a path and its bytes")
const version = node(R, 84, "New version", "immutable; the ETag is its id")
const searchable = node(L, 166, "Searchable at once", "small text, by its words")
const index = node(R, 298, "Parse and index", "chunks, vectors, full text")
const extract = node(L, 298, "Extract", "knowledge and memories")
const provenance = node(L, 380, "Provenance", "version, quote, evidence count", { accent: true })
const relations = node(R, 380, "Memory relations", "updates: one replaces another")
const edit = node(L, 512, "Edit", "re-anchored, or stale until replaced")
const del = node(R, 512, "Delete", "memories suspended, hidden")
const restore = node(L, 594, "Restore", "the same memories, no model call")
const purge = node(R, 594, "Purge", "kept only if another file backs it")
const stale = node(L, 726, "Stale past the grace period", "retired; history kept")
const gone = node(R, 726, "No sources left", "reported; deleted only with apply")
const unused = node(L, 808, "Long unused", "off by default; reports only")
// Between the two columns: a connector that must pass a row without touching its parts runs here.
const GUTTER = (L + W + R) / 2

const coreLoop = {
  title: "The core loop of Mirabase",
  desc: "A write creates a version. Small text is searchable at once; workers parse and index the version, extract knowledge and memories, and record each memory's provenance. An edit re-anchors memories or marks them stale; a delete suspends them and a restore brings them back; a purge removes the file as a source. A sweep retires memories stale past the grace period and reports memories that have no sources left.",
  width: 720,
  height: 896,
  legend: { x: 40, y: 30, accent: "provenance" },
  zones: [
    { x: 20, y: 52, w: 680, h: 188, label: "REQUEST" },
    { x: 20, y: 266, w: 680, h: 188, label: "WORKER (BACKGROUND)" },
    { x: 20, y: 480, w: 680, h: 188, label: "WHEN THE FILE CHANGES" },
    { x: 20, y: 694, w: 680, h: 188, label: "FORGETTING (A SWEEP, NO MODEL CALLS)" },
  ],
  nodes: [write, version, searchable, index, extract, provenance, relations, edit, del, restore, purge, stale, gone, unused],
  edges: [
    { points: [[write.x + W, 113], [version.x, 113]] },
    { points: [[version.x + 40, version.y + H], [version.x + 40, 195], [searchable.x + W, 195]] },
    { points: [[mid(version) + 60, version.y + H], [mid(version) + 60, index.y]], background: true },
    { points: [[index.x, 327], [extract.x + W, 327]], background: true },
    { points: [[mid(extract), extract.y + H], [mid(extract), provenance.y]], background: true },
    { points: [[provenance.x + W, 409], [relations.x, 409]], background: true },
    { points: [[edit.x + W, edit.y + 44], [GUTTER, edit.y + 44], [GUTTER, stale.y + 14], [stale.x + W, stale.y + 14]], background: true },
  ],
}

// Overview: a left block (callers, API, Space, storage) and a right column (models, worker).
const c = (x, y, w, h, title, sub, extra = {}) => ({ x, y, w, h, title, sub, ...extra })
const ov = {
  agents: c(32, 70, 136, 56, "Agents", "MCP, skills"),
  apps: c(182, 70, 136, 56, "Apps", "SDKs, REST"),
  ops: c(332, 70, 136, 56, "Operators", "CLI, metrics"),
  keys: c(32, 200, 136, 56, "Keys", "who may do what"),
  files: c(182, 200, 136, 56, "Files", "versions, merge"),
  retrieval: c(328, 200, 144, 56, "Retrieval", "context, answers"),
  paths: c(44, 362, 132, 48, "Paths", ""),
  versions: c(184, 362, 132, 48, "Versions", ""),
  branches: c(324, 362, 132, 48, "Branches", ""),
  fulltext: c(44, 460, 132, 48, "Full text", ""),
  vectors: c(184, 460, 132, 48, "Vectors", ""),
  tables: c(324, 460, 132, 48, "Tables", ""),
  memories: c(44, 558, 132, 48, "Memories", ""),
  prov: c(184, 558, 132, 48, "Provenance", "", { accent: true }),
  memorymd: c(324, 558, 132, 48, "MEMORY.md", ""),
  pack: c(44, 652, 412, 56, "Context pack", "files, passages, memories; rechecked; fits a budget"),
  embed: c(522, 70, 206, 56, "Embeddings", "vectors for search"),
  rerank: c(522, 136, 206, 56, "Reranker", "orders candidates"),
  llm: c(522, 202, 206, 56, "Chat model", "answers, extraction"),
  parse: c(522, 338, 206, 58, "Parse", "files to text"),
  idx: c(522, 432, 206, 58, "Index", "chunks, vectors"),
  distill: c(522, 526, 206, 58, "Extract", "knowledge, memory"),
  sweep: c(522, 620, 206, 58, "Sweep", "lifecycle, forgetting"),
  maindb: c(32, 788, 224, 56, "Main database", "records, jobs, access"),
  vindex: c(268, 788, 224, 56, "Vector index", "derived; still back it up"),
  objects: c(504, 788, 224, 56, "Object store", "original files"),
}
const overview = {
  title: "Mirabase architecture",
  desc: "Agents, applications and operators call one API. A Space holds four layers: files with versions and branches, a knowledge base built from them, memories with their provenance, and the context compiler, which packs all three into one context pack per task within a token budget. Workers parse, index, extract and sweep in the background, using the models. Records live in the main database, vectors in the vector index, originals in the object store.",
  width: 760,
  height: 870,
  legend: { x: 32, y: 26, accent: "provenance" },
  zones: [
    { x: 20, y: 44, w: 460, h: 96, label: "CALLER" },
    { x: 20, y: 174, w: 460, h: 96, label: "MIRABASE API" },
    { x: 20, y: 304, w: 460, h: 416, label: "SPACE" },
    { x: 32, y: 330, w: 436, h: 90, label: "FILE SYSTEM" },
    { x: 32, y: 428, w: 436, h: 90, label: "KNOWLEDGE BASE" },
    { x: 32, y: 526, w: 436, h: 90, label: "MEMORY" },
    { x: 32, y: 624, w: 436, h: 90, label: "CONTEXT COMPILER" },
    { x: 510, y: 44, w: 230, h: 226, label: "MODELS (OPTIONAL)" },
    { x: 510, y: 304, w: 230, h: 416, label: "WORKER" },
    { x: 20, y: 762, w: 720, h: 96, label: "STORAGE" },
  ],
  nodes: Object.values(ov),
  // Connectors run between group frames, not into single parts: every caller uses the whole API, the API works on the
  // whole Space, retrieval and the workers use whichever models are configured.
  edges: [
    { points: [[250, 140], [250, 174]] },
    { points: [[250, 270], [250, 304]] },
    { points: [[472, 230], [510, 230]] },
    { points: [[625, 304], [625, 270]], background: true },
    { points: [[522, 555], [480, 555]], background: true },
    { points: [[250, 720], [250, 762]] },
    { points: [[625, 720], [625, 762]], background: true },
  ],
}

// The four layers: one column, so it stays legible when GitHub shrinks it on a phone. Each layer is built from the one
// above it; the context compiler draws on all three and is what an agent reads back.
const LX = 76
const LW = 520
const LH = 66
const layer = (y, title, sub, extra = {}) => ({ x: LX, y, w: LW, h: LH, title, sub, ...extra })
const agent = layer(24, "Your agent or app", "REST /v2 · MCP · TypeScript, Python, Go SDKs")
const files = layer(150, "Versioned files", "paths, immutable versions, branches, trash", { tag: "LAYER 1" })
const knowledge = layer(266, "Extracted knowledge", "parsed and indexed: full text, vectors, tables", { tag: "LAYER 2" })
const memory = layer(382, "Memory with provenance", "facts that cite a file version and a sentence", { tag: "LAYER 3" })
const compiler = layer(498, "Context compiler", "one pack per task, within a token budget", { tag: "LAYER 4", accent: true })
const SPINE = LX + 64
const RETURN = LX + LW + 44
const RAIL = LX - 20 // the compiler reads all three layers: taps from each into one rail on the left
const layers = {
  title: "The four layers of a Mirabase Space",
  desc: "An agent or app writes files and conversations through the REST API, MCP or an SDK. They are stored as versioned files; workers parse and index each version into knowledge, then extract memories that cite a file version and a sentence. The context compiler reads all three layers and returns one pack per task, within a token budget, with every item cited.",
  width: 716,
  height: 640,
  pad: 16,
  font: { zone: 12.5, label: 13.5, title: 17, sub: 14, legend: 13 },
  legend: { x: LX, y: 610, accent: "what the agent reads", background: "background", request: "request", step: [124, 156] },
  zones: [{ x: LX - 52, y: 124, w: LW + 68, h: 456, label: "SPACE" }],
  nodes: [agent, files, knowledge, memory, compiler],
  edges: [
    { points: [[SPINE, agent.y + LH], [SPINE, files.y]], label: "write files and conversations", labelAt: [SPINE + 12, agent.y + LH + 22] },
    { points: [[SPINE, files.y + LH], [SPINE, knowledge.y]], background: true, label: "parse, chunk, embed, index", labelAt: [SPINE + 12, files.y + LH + 30] },
    { points: [[SPINE, knowledge.y + LH], [SPINE, memory.y]], background: true, label: "extract facts, keep the quote", labelAt: [SPINE + 12, knowledge.y + LH + 30] },
    { points: [[LX, files.y + LH / 2], [RAIL, files.y + LH / 2], [RAIL, compiler.y + LH / 2], [LX, compiler.y + LH / 2]], label: "packs from all three layers", labelAt: [SPINE - 52, memory.y + LH + 30] },
    { points: [[LX, knowledge.y + LH / 2], [RAIL, knowledge.y + LH / 2]], arrowless: true },
    { points: [[LX, memory.y + LH / 2], [RAIL, memory.y + LH / 2]], arrowless: true },
    { points: [[LX + LW, compiler.y + LH / 2], [RETURN, compiler.y + LH / 2], [RETURN, agent.y + LH / 2], [LX + LW, agent.y + LH / 2]], label: "context pack, every item cited", labelAt: [RETURN + 18, (agent.y + compiler.y + LH) / 2], labelRotate: 90 },
  ],
}

for (const [name, spec] of [["layers", layers], ["core-loop", coreLoop], ["overview", overview]]) {
  for (const theme of Object.keys(THEMES)) writeFileSync(join(OUT, `${name}-${theme}.svg`), svg(spec, theme))
}
console.log("wrote layers, core-loop and overview, light and dark")
