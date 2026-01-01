import { zipSync } from "fflate"
import { expect, test } from "vitest"
import { parseOfficeFile, parseTextFile } from "./parsers.js"

const csv = (text: string, filename = "sales.csv", bytes = Buffer.from(text)) => parseTextFile({ filename, mime: "text/plain", bytes })
test("CSV preserves quoted delimiters, escaped quotes, newlines and original row numbers", () => {
  const parsed = csv('地区,销售额,备注\r\n北京,1200,"a,b"\r\n\r\n上海,0,"他说""好""\n下一行|管道"')
  expect(parsed.meta?.["table"]).toMatchObject({ format: "csv", truncated: false, sheets: [{ name: null, header_row: 1, row_count: 4, column_count: 3 }] })
  expect(parsed.content).toBe('| 行 | 地区 | 销售额 | 备注 |\n| --- | --- | --- | --- |\n| 2 | 北京 | 1200 | a,b |\n| 4 | 上海 | 0 | 他说"好"<br>下一行\\|管道 |')
  expect(parsed).toMatchObject({ tableGrids: [{ sheet: null, rows: [[1, [[1, "地区", "地区", "string"], [2, "销售额", "销售额", "string"], [3, "备注", "备注", "string"]]], [2, [[1, "北京", "北京", "string"], [2, 1200, "1200", "number"], [3, "a,b", "a,b", "string"]]], [4, [[1, "上海", "上海", "string"], [2, 0, "0", "number"], [3, '他说"好"\n下一行|管道', '他说"好"\n下一行|管道', "string"]]]] }] })
})
test.each([",", ";", "\t", "|"])("CSV sniffs %j across quoted data", (delimiter) => {
  expect(csv(`地区${delimiter}金额\n"北,京"${delimiter}12`).meta?.["table"]).toMatchObject({ sheets: [{ column_count: 2, header_row: 1 }] })
})
test("TSV, BOM, UTF-16 and GBK use the text decoder", () => {
  expect(csv("\ufeff地区\t金额\n北京\t10", "sales.tsv").meta?.["table"]).toMatchObject({ format: "tsv" })
  const utf16 = Buffer.concat([Buffer.from([255, 254]), Buffer.from("地区,金额\n北京,10", "utf16le")])
  expect(csv("", "sales.csv", utf16).content).toContain("北京")
  const gbk = Buffer.from([0xb5,0xd8,0xc7,0xf8,44,0xbd,0xf0,0xb6,0xee,10,0xb1,0xb1,0xbe,0xa9,44,49,48])
  expect(csv("", "sales.csv", gbk).content).toContain("北京")
})
test("numeric tables have letter headings; two text header rows retain the first row", () => {
  expect(csv("1,2\n3,4").meta?.["table"]).toMatchObject({ sheets: [{ header_row: null, columns: [{ name: "A" }, { name: "B" }] }] })
  expect(csv("地区,金额\n城市,人民币\n北京,10").meta?.["table"]).toMatchObject({ sheets: [{ header_row: 1 }] })
})
test("textual CSV headers above dates, amounts and addresses are detected", () => {
  const incidents = csv("date,service,severity,summary\n2026-10-03,checkout,SEV2,Payment timeouts\n2026-10-17,search,SEV3,Slow index\n2026-11-02,checkout,SEV1,Outage")
  expect(incidents.meta?.["table"]).toMatchObject({ sheets: [{ header_row: 1, columns: [{ name: "date" }, { name: "service" }, { name: "severity" }, { name: "summary" }] }] })
  expect(csv('region,revenue,margin\nnorth,"$1,200",85%\nsouth,$900,12%').meta?.["table"]).toMatchObject({ sheets: [{ header_row: 1 }] })
  expect(csv("name,email\nLin,lin@example.com\nAo,ao@example.com").meta?.["table"]).toMatchObject({ sheets: [{ header_row: 1, columns: [{ name: "name" }, { name: "email" }] }] })
  // All-text tables: a first row of labels that name columns and never repeat below.
  expect(csv("service,owner,team,channel\ncheckout,lin,payments,#pay\nsearch,ao,discovery,#search\nlogin,lin,identity,#auth").meta?.["table"])
    .toMatchObject({ sheets: [{ header_row: 1, columns: [{ name: "service" }, { name: "owner" }, { name: "team" }, { name: "channel" }] }] })
  expect(csv("incident_id,service,severity,summary\nINC-1,checkout,SEV2,Payment timeouts\nINC-2,search,SEV3,Slow index").meta?.["table"]).toMatchObject({ sheets: [{ header_row: 1 }] })
  expect(csv("服务,负责人,团队\n结账,林,支付\n搜索,敖,发现").meta?.["table"]).toMatchObject({ sheets: [{ header_row: 1, columns: [{ name: "服务" }, { name: "负责人" }, { name: "团队" }] }] })
  // A label that repeats below is data; a first row with no column word stays unread.
  expect(csv("name,team\nlin,payments\nname,search").meta?.["table"]).toMatchObject({ sheets: [{ header_row: null }] })
  expect(csv("alice,engineer\nbob,manager\ncarol,designer").meta?.["table"]).toMatchObject({ sheets: [{ header_row: null }] })
  // No value-shaped column, or a value-shaped first row: no header.
  expect(csv("alice,engineer\nbob,manager").meta?.["table"]).toMatchObject({ sheets: [{ header_row: null }] })
  expect(csv("alice,2026-10-01\nbob,2026-10-02").meta?.["table"]).toMatchObject({ sheets: [{ header_row: null }] })
})
test("header detection stays linear on 32,000-character cells shaped like a broken e-mail address", () => {
  // `[^\s@]+@[^\s@]+\.[^\s@]+` took half a second per cell like this one; ten of them in a header row took five.
  // Distinct cells: a first row with repeated values is never a header, and the shapes would not be tried at all.
  const cell = (i: number) => `a${i}@${".".repeat(31_900)} x`
  const started = performance.now()
  const parsed = csv(`${Array.from({ length: 10 }, (_, i) => cell(i)).join(",")}\n${Array.from({ length: 10 }, (_, i) => `v${i}@mail.example.co.uk`).join(",")}`)
  expect(performance.now() - started).toBeLessThan(1_000)
  // Not an address, so the long cells are text above a column of addresses: a header row.
  expect(parsed.meta?.["table"]).toMatchObject({ sheets: [{ header_row: 1, column_count: 10 }] })
  // Dotted local parts and multi-label domains are still addresses.
  expect(csv("name,email\nLin,lin.x@mail.example.co.uk\nAo,ao+tag@example.com").meta?.["table"]).toMatchObject({ sheets: [{ header_row: 1 }] })
})
test("cell truncation is metadata only and bounded at 32000 characters", () => {
  const parsed = csv(`标题,数\n${"字".repeat(32001)},1`)
  expect(parsed.meta?.["table"]).toMatchObject({ truncated: true, sheets: [{ truncated: true }] })
  expect(parsed.content).toContain("字".repeat(32000))
  expect(parsed.content).not.toContain("字".repeat(32001))
  expect(parsed.content).not.toContain("截断")
})

function workbook(date1904 = false, count = 2): Uint8Array {
  const parts: Record<string, Uint8Array> = {}
  const put = (name: string, text: string) => { parts[name] = Buffer.from(text) }
  put("xl/workbook.xml", `<workbook><workbookPr date1904="${date1904 ? 1 : 0}"/><sheets>${Array.from({length: count}, (_, i) => `<sheet name="${i === 0 ? "销售" : `表${i}`}" r:id="r${i}" state="${i === 0 ? "hidden" : "visible"}"/>`).join("")}</sheets></workbook>`)
  put("xl/_rels/workbook.xml.rels", `<Relationships>${Array.from({length: count}, (_, i) => `<Relationship Id="r${i}" Target="worksheets/sheet${count-i}.xml"/>`).join("")}</Relationships>`)
  put("xl/sharedStrings.xml", "<sst><si><t>地区</t></si><si><r><t>销售</t></r><r><t>额</t></r></si></sst>")
  put("xl/styles.xml", '<styleSheet><numFmts><numFmt numFmtId="164" formatCode="yyyy-mm-dd"/><numFmt numFmtId="165" formatCode="&quot;¥&quot;#,##0.00"/></numFmts><cellXfs><xf numFmtId="0"/><xf numFmtId="9"/><xf numFmtId="4"/><xf numFmtId="164"/><xf numFmtId="165"/></cellXfs></styleSheet>')
  for (let i = 1; i <= count; i++) put(`xl/worksheets/sheet${i}.xml`, i === count ? '<worksheet><cols><col min="3" max="3" hidden="1"/></cols><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row r="3" hidden="1"><c r="A3" t="inlineStr"><is><t>北京</t></is></c><c r="B3" s="2"><f>SUM(B4:B5)</f><v>1234.5</v></c><c r="C3" s="1"><v>0.25</v></c><c r="D3" s="3"><v>60</v></c><c r="E3" s="4"><v>1200</v></c></row></sheetData><mergeCells><mergeCell ref="A3:A4"/></mergeCells></worksheet>' : '<worksheet><sheetData/></worksheet>')
  return zipSync(parts)
}
test("XLSX declaration order, types, formats, formula caches, merges, hidden rows/columns and empty sheets survive", async () => {
  const parsed = await parseOfficeFile({ filename: "sales.xlsx", mime: "application/octet-stream", bytes: workbook() })
  expect(parsed.meta?.["table"]).toMatchObject({ format: "xlsx", sheets: [
    { name: "销售", index: 0, hidden: true, row_count: 3, column_count: 5, header_row: 1, merges: ["A3:A4"], hidden_rows: [3], hidden_columns: [3] },
    { name: "表1", index: 1, row_count: 0, header_row: null },
  ] })
  expect(parsed).toMatchObject({ tableGrids: [{ rows: [expect.anything(), [3, [
    [1, "北京", "北京", "string"], [2, 1234.5, "1,234.50", "number", "SUM(B4:B5)"], [3, 0.25, "25%", "number"], [4, 60, "1900-02-29", "date"], [5, 1200, "¥1,200.00", "number"],
  ]]] }, { rows: [] }] })
})
test("XLSX 1904 date system and 200-sheet limit", async () => {
  const parsed = await parseOfficeFile({ filename: "sales.xlsx", mime: "application/octet-stream", bytes: workbook(true, 201) })
  expect(parsed.content).toContain("1904-03-01")
  expect(parsed.meta?.["table"]).toMatchObject({ truncated: true })
  expect((parsed.meta?.["table"] as { sheets: unknown[] }).sheets).toHaveLength(200)
})


test("table body stays bounded even when repeated sheet headers exhaust the body budget", async () => {
  const header = "字".repeat(32000)
  const parts: Record<string, Uint8Array> = {}
  for (let i = 1; i <= 70; i++) parts[`xl/worksheets/sheet${i}.xml`] = Buffer.from(`<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>${header}</t></is></c></row><row r="2"><c r="A2"><v>1</v></c></row></sheetData></worksheet>`)
  const parsed = await parseOfficeFile({ filename: "wide.xlsx", mime: "application/octet-stream", bytes: zipSync(parts) })
  expect(parsed.content.length).toBeLessThanOrEqual(2_000_000)
  expect(parsed.meta?.["table"]).toMatchObject({ truncated: true })
  expect(parsed.tableGrids).toHaveLength(70)
})

test("one million nonempty CSV cells is a file cap, with the next original coordinate recorded", () => {
  const parsed = csv(`${("1,".repeat(999) + "1\n").repeat(1000)}2`)
  expect(parsed.tableGrids?.[0]?.rows.reduce((count, row) => count + row[1].length, 0)).toBe(1_000_000)
  expect(parsed.meta?.["table"]).toMatchObject({ truncated: true, sheets: [{ truncated_at: { row: 1001, column: 1, reason: "cells" } }] })
})

test("XLSX built-in currency formats preserve the display value alongside the raw number", async () => {
  const parsed = await parseOfficeFile({ filename: "currency.xlsx", mime: "application/octet-stream", bytes: zipSync({
    "xl/styles.xml": Buffer.from('<styleSheet><cellXfs><xf numFmtId="7"/></cellXfs></styleSheet>'),
    "xl/worksheets/sheet1.xml": Buffer.from('<worksheet><sheetData><row r="1"><c r="A1"><v>1234.5</v></c><c r="B1"><v>-1234.5</v></c></row></sheetData></worksheet>'),
  }) })
  expect(parsed.tableGrids?.[0]?.rows).toEqual([[1, [[1, 1234.5, "$1,234.50", "number"], [2, -1234.5, "($1,234.50)", "number"]]]])
})


test("XLSX shared strings cannot amplify a small upload into an unbounded grid object", async () => {
  const bytes = zipSync({
    "xl/sharedStrings.xml": Buffer.from(`<sst><si><t>${"x".repeat(32000)}</t></si></sst>`),
    "xl/worksheets/sheet1.xml": Buffer.from(`<worksheet><sheetData>${Array.from({ length: 1100 }, (_, i) => `<row r="${i+1}"><c t="s"><v>0</v></c></row>`).join("")}</sheetData></worksheet>`),
  })
  const parsed = await parseOfficeFile({ filename: "amplified.xlsx", mime: "application/octet-stream", bytes })
  expect(Buffer.byteLength(JSON.stringify(parsed.tableGrids))).toBeLessThanOrEqual(64 * 1024 * 1024)
  expect(parsed.meta?.["table"]).toMatchObject({ truncated: true, sheets: [{ truncated_at: { reason: "grid_bytes" } }] })
})
