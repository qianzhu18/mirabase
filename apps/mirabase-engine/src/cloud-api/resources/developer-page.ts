import { EngineError } from "../../engine-error.js"
import { parseCloudListQuery } from "../../requests/cloud-resource-input.js"
import { unknownQueryParameter } from "../../requests/unknown-query.js"

export type DeveloperPageQuery = { readonly limit: number; readonly cursor?: string }

/** `/v2` lists take only `cursor` and `limit`, validated like the `/v1` Space list. */
export function parseDeveloperPage(raw: Readonly<Record<string, readonly string[]>>): DeveloperPageQuery {
  const { limit, cursor } = parseCloudListQuery(raw, "spaces")
  return { limit, ...(cursor === undefined ? {} : { cursor }) }
}

export type RawQuery = Readonly<Record<string, readonly string[]>>

export function queryError(message: string, field: string): EngineError {
  return new EngineError("validation_error", 422, message, field)
}

export function singleQuery(raw: RawQuery, key: string): string | undefined {
  const values = raw[key]
  if (values === undefined) return undefined
  if (values.length !== 1) throw queryError("query parameter must be specified once", key)
  return values[0]
}

export function assertOnlyQuery(raw: RawQuery, allowed: readonly string[]): void {
  const unknown = Object.keys(raw).find((key) => !allowed.includes(key))
  if (unknown !== undefined) throw unknownQueryParameter(unknown, allowed)
}
