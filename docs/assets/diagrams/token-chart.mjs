#!/usr/bin/env node
// Builds the token chart of the README's Benchmarks section, in a light and a dark variant:
//
//   node docs/assets/diagrams/token-chart.mjs      # writes docs/assets/token-chart-{light,dark}.svg
//
// Same visual language as build.mjs: monochrome, mono labels, one accent. Bar lengths are to scale and the axis starts at
// 0; a dashed rule carries the end of the baseline bar down to the Mirabase row. The numbers come from docs/benchmarks.md ("LoCoMo token use"); change them there and here together.
import { writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const OUT = join(dirname(fileURLToPath(import.meta.url)), "..")

const THEMES = {
  light: { bg: "#f4f4f1", text: "#141414", muted: "#55555b", line: "#b4b4b0", frame: "#8a8a8f", base: "#c6c6c1", accent: "#27486f" },
  dark: { bg: "#111112", text: "#ececea", muted: "#a4a4aa", line: "#46464c", frame: "#77777d", base: "#4b4b52", accent: "#9ec0ea" },
}
const MONO = "ui-monospace, SFMono-Regular, Menlo, Consolas, 'Liberation Mono', monospace"

const ROWS = [
  { label: ["Whole conversation", "in the prompt"], tokens: 31299, accuracy: "86.10%", accent: false },
  { label: ["Mirabase context", "deep tier, 4,000-token budget"], tokens: 5510, accuracy: "82.92%", accent: true },
]
const HEADLINE = "82% fewer input tokens, 96% of the accuracy"
const TITLE = "Input tokens per question on LoCoMo, Claude Haiku answering"
const DESC =
  "Bar chart of input tokens per question on LoCoMo with Claude Haiku answering. Whole conversation in the prompt: 31,299 tokens, 86.10% accuracy. " +
  "Mirabase context (deep tier, 4,000-token budget): 5,510 tokens, 82.92% accuracy. 82% fewer input tokens, 96% of the accuracy."
const REDUCTION = "−82%"

const WIDTH = 820
const X0 = 292 // the axis origin (0 tokens)
const PLOT = 320 // pixels for AXIS_MAX tokens
const AXIS_MAX = 35000
const TICKS = [0, 10000, 20000, 30000]
const ACCURACY_X = WIDTH - 28 // right edge of the accuracy column
const scale = (tokens) => (tokens / AXIS_MAX) * PLOT
const grouped = (n) => n.toLocaleString("en-US")

function svg(theme) {
  const t = THEMES[theme]
  const top = 104
  const rowHeight = 66
  const barHeight = 30
  const axisY = top + ROWS.length * rowHeight + 2
  const height = axisY + 44
  const parts = []
  parts.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${height}" viewBox="0 0 ${WIDTH} ${height}" role="img" aria-labelledby="title desc" font-family="${MONO}">`)
  parts.push(`<title id="title">${TITLE}</title><desc id="desc">${DESC}</desc>`)
  parts.push(`<rect width="100%" height="100%" fill="${t.bg}"/>`)
  parts.push(`<text x="24" y="40" fill="${t.text}" font-size="20" font-weight="700">${HEADLINE}</text>`)
  parts.push(`<text x="24" y="66" fill="${t.muted}" font-size="14">${TITLE}</text>`)
  parts.push(`<text x="${ACCURACY_X}" y="${top - 8}" fill="${t.muted}" font-size="13" text-anchor="end" letter-spacing="1">ACCURACY</text>`)
  parts.push(`<text x="${X0}" y="${top - 8}" fill="${t.muted}" font-size="13" letter-spacing="1">INPUT TOKENS PER QUESTION</text>`)
  parts.push(`<path d="M${X0} ${top} L${X0} ${axisY}" stroke="${t.frame}" stroke-width="1"/>`)
  parts.push(`<path d="M${X0} ${axisY} L${X0 + PLOT} ${axisY}" stroke="${t.line}" stroke-width="1"/>`)
  for (const tick of TICKS) {
    const x = X0 + scale(tick)
    parts.push(`<path d="M${x} ${axisY} L${x} ${axisY + 5}" stroke="${t.frame}" stroke-width="1"/>`)
    parts.push(`<text x="${x}" y="${axisY + 22}" fill="${t.muted}" font-size="12.5" text-anchor="middle">${grouped(tick)}</text>`)
  }
  const baseEnd = X0 + scale(ROWS[0].tokens)
  ROWS.forEach((row, index) => {
    const y = top + index * rowHeight + (rowHeight - barHeight) / 2
    const mid = y + barHeight / 2
    const w = scale(row.tokens)
    parts.push(`<text x="24" y="${y + 12}" fill="${t.text}" font-size="15.5" font-weight="700">${row.label[0]}</text>`)
    parts.push(`<text x="24" y="${y + 31}" fill="${t.muted}" font-size="13.5">${row.label[1]}</text>`)
    parts.push(`<rect x="${X0}" y="${y}" width="${w.toFixed(1)}" height="${barHeight}" fill="${row.accent ? t.accent : t.base}"/>`)
    const labelX = X0 + w + 10
    const reduction = row.accent ? `<tspan fill="${t.accent}" font-weight="700">  ${REDUCTION}</tspan>` : ""
    parts.push(`<text x="${labelX.toFixed(1)}" y="${mid + 5.5}" fill="${t.text}" font-size="15.5"><tspan font-weight="700">${grouped(row.tokens)}</tspan><tspan fill="${t.muted}"> tokens</tspan>${reduction}</text>`)
    if (row.accent) {
      // Where the baseline bar ends, carried down to this row, so the gap reads against the same scale.
      const baseBottom = top + (rowHeight - barHeight) / 2 + barHeight
      parts.push(`<path d="M${baseEnd.toFixed(1)} ${baseBottom} L${baseEnd.toFixed(1)} ${y + barHeight}" stroke="${t.frame}" stroke-width="1" stroke-dasharray="3 4"/>`)
    }
    parts.push(`<text x="${ACCURACY_X}" y="${mid + 5.5}" fill="${t.text}" font-size="15.5" text-anchor="end">${row.accuracy}</text>`)
  })
  parts.push(`</svg>`)
  return `${parts.join("\n")}\n`
}

for (const theme of Object.keys(THEMES)) writeFileSync(join(OUT, `token-chart-${theme}.svg`), svg(theme))
