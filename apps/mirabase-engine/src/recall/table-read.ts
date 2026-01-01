import type { Engine } from "../engine.js"
import { EngineError } from "../engine-error.js"
import { loadTableGrid } from "../tables/storage.js"
import { readTableWindow, type TableReadInput } from "../tables/read.js"
import type { AuthContext } from "../access/auth/index.js"
import { readVisibleTableMetadata, type HeldVersionAccess } from "../entries/entry-store.js"

export async function readVisibleTableData(
  engine: Engine,
  auth: AuthContext,
  entryId: string,
  versionId: string,
  selector?: string | number,
  access?: Pick<HeldVersionAccess, "includeTrashed">,
) {
  const metadata = await readVisibleTableMetadata(engine.db, auth, entryId, versionId, access)
  const sheet = selector === undefined ? metadata?.sheets[0] : metadata?.sheets.find((sheet) => sheet.name === selector) ?? metadata?.sheets.find((sheet) => String(sheet.index) === String(selector))
  if (sheet === undefined) return undefined
  const grid = await loadTableGrid(engine, auth.tenant_id, sheet)
  // Permissions may have changed while fetching the immutable sidecar. Fail closed.
  const current = await readVisibleTableMetadata(engine.db, auth, entryId, versionId, access)
  if (current === undefined || current.sheets[sheet.index]?.grid_hash !== sheet.grid_hash || current.sheets[sheet.index]?.grid_ref !== sheet.grid_ref) return undefined
  return { sheet, grid, sheets: current.sheets }
}

export async function readVisibleTable(
  engine: Engine,
  auth: AuthContext,
  entryId: string,
  versionId: string,
  input: TableReadInput,
  access?: Pick<HeldVersionAccess, "includeTrashed">,
) {
  const data = await readVisibleTableData(engine, auth, entryId, versionId, input.sheet, access)
  if (data === undefined) throw new EngineError("not_found", 404, "Version table not found", "version_id")
  return readTableWindow(data.sheet, data.grid, input, data.sheets)
}
