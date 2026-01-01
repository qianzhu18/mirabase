import type { DeveloperApiLimits } from "../developer-api/config.js"
import type { Context } from "hono"
import { isDeveloperMcpTransportPath } from "./mcp/paths.js"
import { z } from "zod"

import { EngineError, type ValidationIssue } from "../engine-error.js"
import { handlerRouteOf, type ObservabilityVariables } from "../observability/http.js"
import { noteRequestAttribution } from "../observability/provider-calls.js"
import {
  assertNoAuthContextHeaderOverrides,
  assertNoAuthContextOverrides,
  resolveAuthContext,
  type AuthContext,
  type AuthServices,
} from "../access/auth/index.js"
import { delegatedMcpOnly, forbidden, unauthorized } from "../access/auth/errors.js"
import { currentInternalCloudAuth } from "../access/auth/internal-request-context.js"
import type { ConsoleSession } from "../access/auth/console-principal.js"
import { assertMetadataScopeRoute } from "./key-metadata-scope.js"
import type { RequestLogState } from "./request-logs/middleware.js"
import type { RequestBilling, RequestOperation } from "./request-charge.js"

export type CloudHonoEnv = {
  // `cloudAuth` is resolved and attached by the tenant scope middleware (`tenant-middleware.ts`), so the route need not
  // verify the signature and query the directory again. Routes work without it.
  Variables: ObservabilityVariables & {
    cloudAuth?: AuthContext
    /** Total body read timeout. Only the `/v2` middleware sets it; `/v1` is unaffected. */
    bodyReadTimeoutMs?: number
    /** The real Space resolved from `/v2/spaces/default/...`; see `developer-default-space.ts`. */
    defaultSpaceId?: string
    /**
     * Marks `/mcp` as the developer API transport, whose tools all go through `/v2`. The App's `/mcp` lacks the mark
     * and still returns 403 for keys.
     */
    developerMcp?: true
    /**
     * Marks a developer API request, whose identity must carry `path_scoped`. Set only by the middleware of
     * `registerDeveloperRoutes`.
     */
    pathScoped?: true
    /**
     * The request came in on a console session. Set only by `consoleSessionGate` after it recognizes the cookie; it
     * leaves requests with `Authorization` alone, so key and OIDC requests lack the mark. Session-only routes
     * (`/v2/team`) use it to reject other credentials.
     */
    consoleSession?: ConsoleSession
    /**
     * Request log state of the developer API (`request-logs/middleware.ts`): routes add the trace id and the completion
     * of streamed answers. Set only by that layer.
     */
    requestLog?: RequestLogState
    /**
     * The per-request token charge of this request: the three
     * retrieval routes set it on success and `developerBillingMiddleware` charges after the response is final. Unread
     * when billing is off.
     */
    billableRequest?: RequestOperation
    /**
     * The limits of this caller's plan (free plan or balance tier applied), as the request-rate middleware resolved
     * them (`developerRequestLimit`). Retrieval routes read the per-principal slot count from it; absent when the
     * middleware had no plan to apply, and the deployment's limits then hold.
     */
    developerPlanLimits?: DeveloperApiLimits
    /**
     * Billing handle of this request for prepaid accounts (set by `developerBillingMiddleware`): retrieval routes use
     * it before writing the body to charge the per-request fee and to read the usage of the request (the `usage`
     * object). Absent when billing is off or the account is not prepaid.
     */
    billing?: RequestBilling
  }
}

/**
 * Byte limit of the JSON body on routes that carry content (`readCloudJson(..., { content: true })`), for an
 * authenticated caller. The largest valid write is text plus page HTML of `CONTENT_MAX_CHARS` each; at up to 4 UTF-8
 * bytes per character plus escaping, 32 MiB is enough. Anything larger would fail field validation anyway and need not
 * be read into memory.
 */
export const CLOUD_JSON_MAX_BYTES = 32 * 1024 * 1024

/**
 * Limit for routes without content. Parameters, filters and id lists are far smaller, and a few megabytes of wrongly
 * typed arrays could otherwise stall the process for seconds and take hundreds of megabytes.
 */
export const CLOUD_SMALL_JSON_MAX_BYTES = 256 * 1024

/**
 * Maximum nesting depth of a body: deeper structures have no valid use and would overflow the stack of recursive checks
 * (identity override fields, filter expressions).
 */
export const JSON_MAX_DEPTH = 64

/**
 * Maximum elements of any array in a body: the largest valid list is the part list of a multipart upload (10000 parts).
 */
export const JSON_MAX_ARRAY_ITEMS = 10_000

/** Maximum keys of one object: metadata, filters and tool arguments are far smaller. */
export const JSON_MAX_OBJECT_KEYS = 1_000

/**
 * Maximum total number of values in a body (each array element and object member counts, nested ones included). Bodies
 * with content are large in strings, not in value count: the largest valid structure is a 10000-part list, about thirty
 * thousand values. Without the limit, tens of megabytes of empty objects or millions of metadata keys could exhaust the
 * heap.
 */
export const JSON_MAX_TOTAL_VALUES = 100_000

/**
 * Bytes read before the caller is authenticated. Small bodies still follow the frozen order of identity override check
 * first, then 401. Larger ones get a 401 directly: a caller without valid credentials must not make the process
 * allocate large buffers.
 */
export const UNAUTHENTICATED_JSON_MAX_BYTES = 64 * 1024

function payloadTooLarge(): EngineError {
  return new EngineError("payload_too_large", 413, "request body exceeds the JSON size limit", "body")
}

function bodyReadTimedOut(): EngineError {
  return new EngineError("request_timeout", 408, "the request body did not arrive in time", "body", true)
}

const BODY_READ_EXPIRED = Symbol("body-read-expired")

/** Counts the bytes actually read and stops at the limit. Returns undefined when the limit is exceeded. */
async function readBodyBytesWithin(request: Request, maxBytes: number, timeoutMs?: number): Promise<Uint8Array | undefined> {
  const declared = request.headers.get("content-length")
  if (declared !== null && /^\d+$/.test(declared.trim()) && Number(declared.trim()) > maxBytes) {
    // Not awaited: cancelling may wait for bytes the client is still sending, and the refusal must not.
    void request.body?.cancel().catch(() => undefined)
    return undefined
  }
  if (request.body === null) return new Uint8Array(0)
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  let timer: NodeJS.Timeout | undefined
  const expired = timeoutMs === undefined ? undefined
    : new Promise<typeof BODY_READ_EXPIRED>((resolve) => { timer = setTimeout(() => { resolve(BODY_READ_EXPIRED) }, timeoutMs) })
  try {
    for (;;) {
      const pending = reader.read()
      const result = expired === undefined ? await pending : await Promise.race([pending, expired])
      if (result === BODY_READ_EXPIRED) {
        // The cancel is not awaited: the client is the one that stopped sending, and the cancel may never settle.
        void reader.cancel().catch(() => undefined)
        throw bodyReadTimedOut()
      }
      if (result.done) break
      const { value } = result
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined)
        return undefined
      }
      chunks.push(value)
    }
  } finally {
    clearTimeout(timer)
  }
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes
}

function shapeRejected(message: string): EngineError {
  return new EngineError("validation_error", 422, message, "body")
}

const HEX = (code: number): number => {
  if (code >= 48 && code <= 57) return code - 48
  if (code >= 65 && code <= 70) return code - 55
  if (code >= 97 && code <= 102) return code - 87
  return -1
}

/**
 * Returns the value of the four hex digits at `text[at..at+4]`, or -1 if they are not hex (`JSON.parse` then reports
 * the syntax error).
 */
function hex4(text: string, at: number): number {
  if (at + 4 > text.length) return -1
  let value = 0
  for (let index = at; index < at + 4; index += 1) {
    const digit = HEX(text.charCodeAt(index))
    if (digit < 0) return -1
    value = value * 16 + digit
  }
  return value
}

/**
 * Scans the shape of a body before it is parsed: nesting deeper than `JSON_MAX_DEPTH`, an array with more than
 * `JSON_MAX_ARRAY_ITEMS` elements, or a string with NUL or a lone surrogate (`\u0000`, `\ud800`, which the database
 * cannot store) is a 422 before `JSON.parse`. It scans characters without allocating, so megabytes of wrongly typed
 * arrays are never materialized as objects.
 * Syntax errors are left to `JSON.parse` (400).
 */
export function assertJsonShape(
  text: string,
  maxDepth = JSON_MAX_DEPTH,
  maxItems = JSON_MAX_ARRAY_ITEMS,
  maxKeys = JSON_MAX_OBJECT_KEYS,
  maxValues = JSON_MAX_TOTAL_VALUES,
): void {
  // One slot per level: whether it is an array, the commas seen and whether it has an element. Depth is bounded, so the
  // stacks have a fixed size.
  const isArray = new Uint8Array(maxDepth + 1)
  const commas = new Uint32Array(maxDepth + 1)
  let depth = 0
  let inString = false
  // Each comma and each opened container counts as one value (the first member has no comma and is covered by its
  // container), giving an upper bound on the number of values.
  let values = 0
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (inString) {
      if (code === 0x22) {
        inString = false
      } else if (code === 0x5c) {
        const next = text.charCodeAt(index + 1)
        if (next === 0x75) {
          const unit = hex4(text, index + 2)
          if (unit === 0) throw shapeRejected("strings in the request body cannot contain NUL characters")
          if (unit >= 0xdc00 && unit <= 0xdfff) throw shapeRejected("strings in the request body must be valid Unicode (unpaired surrogate)")
          if (unit >= 0xd800 && unit <= 0xdbff) {
            const low = text.charCodeAt(index + 6) === 0x5c && text.charCodeAt(index + 7) === 0x75 ? hex4(text, index + 8) : -1
            if (low < 0xdc00 || low > 0xdfff) throw shapeRejected("strings in the request body must be valid Unicode (unpaired surrogate)")
            index += 6
          }
          if (unit >= 0) index += 4
        }
        index += 1
      }
      continue
    }
    if (code === 0x22) {
      inString = true
    } else if (code === 0x5b || code === 0x7b) {
      values += 1
      if (values > maxValues) throw shapeRejected(`the request body has more than ${String(maxValues)} values`)
      depth += 1
      if (depth > maxDepth) throw shapeRejected(`the request body nests deeper than ${String(maxDepth)} levels`)
      isArray[depth] = code === 0x5b ? 1 : 0
      commas[depth] = 0
    } else if (code === 0x5d || code === 0x7d) {
      if (depth > 0) depth -= 1
    } else if (code === 0x2c && depth > 0) {
      values += 1
      if (values > maxValues) throw shapeRejected(`the request body has more than ${String(maxValues)} values`)
      const seen = (commas[depth] ?? 0) + 1
      commas[depth] = seen
      if (isArray[depth] === 1 && seen >= maxItems) throw shapeRejected(`an array in the request body has more than ${String(maxItems)} items`)
      if (isArray[depth] === 0 && seen >= maxKeys) throw shapeRejected(`an object in the request body has more than ${String(maxKeys)} keys`)
    }
  }
}

export async function readBodyTextWithin(request: Request, maxBytes: number, timeoutMs?: number): Promise<string | undefined> {
  const bytes = await readBodyBytesWithin(request, maxBytes, timeoutMs)
  return bytes === undefined ? undefined : new TextDecoder().decode(bytes)
}

/**
 * Reads the body of a `/v2` Files request, which is the file itself. The caller authenticates first; this only enforces
 * the limit.
 */
export async function readCloudBytes(context: Context<CloudHonoEnv>, maxBytes: number): Promise<Uint8Array> {
  const bytes = await readBodyBytesWithin(context.req.raw, maxBytes, context.get("bodyReadTimeoutMs"))
  if (bytes === undefined) {
    // The rest of the body is not read: closing the connection stops a client that is still uploading, instead of
    // letting it send every byte before it reads the 413.
    context.header("connection", "close")
    throw new EngineError("payload_too_large", 413, `the file is larger than the ${maxBytes}-byte limit of a single request; send it through uploads (POST /v2/spaces/{space_id}/uploads)`, "body")
  }
  return bytes
}

export type ReadCloudJsonOptions = {
  /**
   * The caller has already authenticated with its own credentials (internal lifecycle, provisioning credentials).
   * Public cloud routes do not set it and rely on the identity resolved by the tenant middleware.
   */
  readonly authenticated?: boolean
  /** The body may be omitted entirely (POST without a body); that equals `{}`. */
  readonly allowEmpty?: boolean
  /**
   * The route's body carries content (entries, files, ingested text, conversations, proposals, page context): the limit
   * is `CLOUD_JSON_MAX_BYTES`. Routes without content read only `CLOUD_SMALL_JSON_MAX_BYTES`.
   */
  readonly content?: boolean
}

export async function readCloudJson(
  context: Context<CloudHonoEnv>,
  options: ReadCloudJsonOptions = {},
): Promise<unknown> {
  const authenticated = options.authenticated === true
    || context.get("cloudAuth") !== undefined
    || currentInternalCloudAuth() !== undefined
  const text = await readBodyTextWithin(
    context.req.raw,
    !authenticated ? UNAUTHENTICATED_JSON_MAX_BYTES : options.content === true ? CLOUD_JSON_MAX_BYTES : CLOUD_SMALL_JSON_MAX_BYTES,
    context.get("bodyReadTimeoutMs"),
  )
  if (text === undefined) {
    if (authenticated) throw payloadTooLarge()
    // Identity override fields in headers and the query string are still reported before the 401, in the same order as
    // route authentication.
    // The body is too large to inspect and is rejected as having no valid credentials.
    assertNoAuthContextHeaderOverrides(context.req.header())
    assertNoAuthContextOverrides(context.req.queries(), "query")
    throw unauthorized()
  }
  if (options.allowEmpty === true && text.trim() === "") return {}
  assertJsonShape(text)
  try {
    return JSON.parse(text) as unknown
  } catch (error) {
    if (error instanceof SyntaxError) {
      // A body that is not JSON at all usually means the wrong Content-Type. The
      // status stays 400: callers already branch on it.
      const type = context.req.header("content-type")?.split(";")[0]?.trim().toLowerCase()
      const hint = type !== undefined && type !== "" && type !== "application/json" && !type.endsWith("+json")
        ? `; this operation takes a JSON body, sent with Content-Type: application/json (got ${type.slice(0, 100)})`
        : ""
      throw new EngineError("invalid_request", 400, `request body must be valid JSON${hint}`, "body")
    }
    throw error
  }
}

/**
 * A custom check (`ctx.addIssue({ code: "custom", params: { code: "..." } })`) can supply its own machine-readable
 * error code, such as "unsupported_media_type" from the upload allowlist. Without one the generic "validation_error" is
 * used.
 */
function issueErrorCode(issue: unknown): string {
  const params = issue !== null && typeof issue === "object" && "params" in issue ? issue.params : undefined
  const code = params !== null && typeof params === "object" && params !== undefined && "code" in params
    ? params.code
    : undefined
  return typeof code === "string" ? code : "validation_error"
}

export function parseCloudInput<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value)
  if (parsed.success) return parsed.data
  const issue = parsed.error.issues[0]
  const field = issue === undefined || issue.path.length === 0 ? undefined : issue.path.join(".")
  const message = issue === undefined ? "request validation failed" : issueMessage(issue, schema)
  const error = new EngineError(issueErrorCode(issue), 422, message, field)
  error.issues = validationIssues(parsed.error.issues, schema)
  throw error
}

/**
 * Names that mean the same Space parameter on different surfaces (REST files and memories `space_id`, retrieval
 * `space_ids`, MCP lean `space`, the SDKs `space`/`spaces`). A request that uses the wrong one is told the right one
 * The public field names are a contract and are not renamed.
 */
const KNOWN_ALTERNATES: Readonly<Record<string, readonly string[]>> = {
  space_id: ["space_ids", "space"],
  space_ids: ["space_id", "space"],
  space: ["space_id", "space_ids"],
  spaces: ["space_ids", "space_id"],
  spaceId: ["space_id", "space_ids"],
  spaceIds: ["space_ids", "space_id"],
}

type SchemaNode = { readonly _zod?: { readonly def?: Record<string, unknown> } }

/** The keys a strict object accepts at `path` of `schema`, when the path leads through plain objects and wrappers. */
function acceptedKeysAt(schema: unknown, path: readonly PropertyKey[]): readonly string[] | undefined {
  let node = schema as SchemaNode | undefined
  let index = 0
  for (let guard = 0; guard < 64 && node !== undefined; guard += 1) {
    const def = node._zod?.def
    if (def === undefined) return undefined
    const type = def["type"]
    if (type === "pipe") { node = def["in"] as SchemaNode; continue }
    if (type === "optional" || type === "nullable" || type === "default" || type === "readonly" || type === "prefault" || type === "catch") {
      node = def["innerType"] as SchemaNode
      continue
    }
    if (type === "lazy") { node = (def["getter"] as () => SchemaNode)(); continue }
    if (type === "array" && index < path.length && typeof path[index] === "number") {
      node = def["element"] as SchemaNode
      index += 1
      continue
    }
    if (type !== "object") return undefined
    const shape = def["shape"] as Readonly<Record<string, SchemaNode>> | undefined
    if (shape === undefined) return undefined
    if (index === path.length) return Object.keys(shape)
    const key = path[index]
    if (typeof key !== "string") return undefined
    node = shape[key]
    index += 1
  }
  return undefined
}

function editDistance(a: string, b: string): number {
  if (Math.abs(a.length - b.length) > 2) return 3
  let previous = Array.from({ length: b.length + 1 }, (_, column) => column)
  for (let row = 1; row <= a.length; row += 1) {
    const current = [row]
    for (let column = 1; column <= b.length; column += 1) {
      const substitution = (previous[column - 1] ?? 0) + (a[row - 1] === b[column - 1] ? 0 : 1)
      current.push(Math.min((previous[column] ?? 0) + 1, (current[column - 1] ?? 0) + 1, substitution))
    }
    previous = current
  }
  return previous[b.length] ?? 3
}

/**
 * The accepted field an unknown key most likely meant: a known alternate first, then a near spelling (at most two
 * edits, keys of four characters or more). `undefined` when the accepted keys cannot be read from the schema: a guess
 * that names a field the route does not have would mislead more than no hint.
 */
export function suggestedField(key: string, accepted: readonly string[] | undefined): string | undefined {
  if (accepted === undefined || accepted.length === 0) return undefined
  const alternate = KNOWN_ALTERNATES[key]?.find((candidate) => accepted.includes(candidate))
  if (alternate !== undefined) return alternate
  if (key.length < 4) return undefined
  let best: { readonly name: string; readonly distance: number } | undefined
  for (const name of accepted) {
    const distance = editDistance(key.toLowerCase(), name.toLowerCase())
    if (distance <= 2 && (best === undefined || distance < best.distance)) best = { name, distance }
  }
  return best?.name
}

function didYouMean(key: string, accepted: readonly string[] | undefined): string {
  const suggestion = suggestedField(key, accepted)
  if (suggestion === undefined) return ""
  return suggestion.endsWith("_ids") ? `; did you mean "${suggestion}" (an array)?` : `; did you mean "${suggestion}"?`
}

/**
 * The message of one issue. Only unknown keys are reworded here, with the field the caller probably meant; `/v2`
 * rewords the rest of the validation library's wording at its own layer (`developerValidationMessage`), so `/v1`
 * messages keep their text.
 */
function issueMessage(issue: z.core.$ZodIssue, schema: unknown): string {
  if (issue.code !== "unrecognized_keys") return issue.message
  const accepted = acceptedKeysAt(schema, issue.path)
  return issue.keys.map((key) => `Unrecognized key: "${key}"${didYouMean(key, accepted)}`).join("; ")
}

/** Maximum issues listed in the envelope: a large, entirely invalid body must not produce an equally large error. */
export const MAX_VALIDATION_ISSUES = 20

/**
 * Flattens all validation issues to one per location. Unknown keys of strict objects get one issue each with `field`
 * naming the key; the validation library merges them into one issue on the parent object, which hides the key.
 */
function validationIssues(issues: readonly z.core.$ZodIssue[], schema: unknown): readonly ValidationIssue[] {
  const out: ValidationIssue[] = []
  for (const issue of issues) {
    const path = issue.path.map(String)
    if (issue.code === "unrecognized_keys") {
      const accepted = acceptedKeysAt(schema, issue.path)
      for (const key of issue.keys) {
        out.push({ field: [...path, key].join("."), code: "validation_error", message: `unknown field: ${key}${didYouMean(key, accepted)}` })
      }
    } else {
      out.push({ ...(path.length === 0 ? {} : { field: path.join(".") }), code: issueErrorCode(issue), message: issueMessage(issue, schema) })
    }
    if (out.length >= MAX_VALIDATION_ISSUES) break
  }
  return out.slice(0, MAX_VALIDATION_ISSUES)
}

/**
 * Authentication entry point for cloud requests.
 *
 * The tenant scope is not set here: a scope set inside an awaited function is invisible to the caller (see the top of
 * `db-tenant-scope.ts`). `tenant-middleware.ts` sets it, because it can wrap the whole handler in a callback.
 *
 * An identity already resolved by the middleware is reused, saving a second signature verification and directory query.
 * Identity override fields in the body are still checked every time, before the reuse: the error order (override first,
 * then 401) is part of the frozen interface and must not change with caching.
 */
export async function authenticateCloudRequest(
  context: Context<CloudHonoEnv>,
  services: AuthServices,
  body?: unknown,
): Promise<AuthContext> {
  assertNoAuthContextHeaderOverrides(context.req.header())
  if (body !== undefined) assertNoAuthContextOverrides(body, "body")
  const internal = currentInternalCloudAuth()
  if (internal !== undefined) return internal
  const preresolved = context.get("cloudAuth")
  const resolved = preresolved ?? await resolveAuthContext(
    {
      authorization: context.req.header("authorization"),
      query: context.req.queries(),
      ...(body === undefined ? {} : { body }),
    },
    services,
  )
  // The identity attached by the middleware already carries the mark. This covers identities resolved by the route
  // itself, so the failure mode is never a wider scope.
  const auth = context.get("pathScoped") === true ? pathScopedAuth(resolved) : resolved
  // The same holds for the metadata scope route allowlist: if the middleware failed to resolve the identity and the
  // route resolves it here, the check runs here; otherwise a scoped key could reach routes outside the allowlist.
  // Checking twice gives the same result.
  if (context.get("pathScoped") === true) assertMetadataScopeRoute(auth, context.req.method, context.req.path)
  // Identities resolved by the route itself are attributed for cost too. A repeated note records the same values.
  if (internal === undefined) noteCloudAttribution(context, auth)
  // The App's `/mcp` runs tools under the session identity, which bypasses the narrowing of keys, so keys are refused
  // there. Developer API tools all go through `/v2`, where narrowing is enforced.
  if (auth.api_key !== undefined && context.req.path === "/mcp" && context.get("developerMcp") !== true) throw forbidden()
  if (auth.delegation !== undefined && context.req.path !== "/mcp") {
    // Only the read-only memory context endpoint is open to delegation; its queries are still rechecked against the
    // grant's Spaces, scope and current owner.
    if (context.req.method !== "GET" || context.req.path !== "/v1/memory/context") throw delegatedMcpOnly()
    if (!auth.delegation.actions.includes("recall")) {
      throw new EngineError("forbidden", 403, "Memory context requires delegated recall authority")
    }
  }
  return auth
}

/**
 * Records the identity of the request in the cost attribution slot (`observability/provider-calls.ts`): every model
 * call made by the request and by jobs it enqueues then carries tenant, key, principal and route. Developer API
 * requests (`/v2` and its `/mcp`) also count toward the hourly request count.
 */
export function noteCloudAttribution(
  context: Context<CloudHonoEnv>,
  auth: AuthContext,
  options: { readonly metered?: boolean } = {},
): void {
  // Attribution is observability only: no failure here may propagate into the request.
  try {
    const path = context.req.path ?? ""
    const route = handlerRouteOf(context)
    noteRequestAttribution({
      tenant: auth.tenant_id,
      principalId: auth.principal_id,
      ...(auth.api_key === undefined ? {} : { apiKeyId: auth.api_key.key_id }),
      ...(route === undefined ? {} : { route }),
      metered: options.metered !== false && (path.startsWith("/v2/") || (isDeveloperMcpTransportPath(path) && auth.api_key !== undefined)),
    })
  } catch {
    // A missing attribution does not affect the request.
  }
}

/**
 * Returns a copy of the identity with `path_scoped` set, for the developer API. App routes do not pass through the
 * middleware that sets `pathScoped` and never get here.
 */
export function pathScopedAuth(auth: AuthContext): AuthContext {
  return auth.path_scoped === true ? auth : Object.freeze({ ...auth, path_scoped: true as const })
}

