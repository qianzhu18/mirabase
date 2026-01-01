import { resolveCostMonitoringConfig, type CostMonitoringConfig } from "../costs/config.js"
import { resolveOperatorNotifyChannels, type OperatorNotifyChannels } from "../costs/operator-notifier.js"
import { planPolicy, type PlanFigures } from "../hosted-seam/plan-policy.js"
import { schemaBuild } from "../migrations/registry.js"
import type { SchemaBuild } from "../migrations/open-registry.js"
import { invalidKnowledgeTopicsSetting } from "./knowledge-topics-config.js"
import { invalidExperienceSwitch, resolveExperience, EXPERIENCE_ENV } from "./experience-config.js"
import { invalidMemoryGraphSwitch, resolveMemoryGraphConfig } from "./memory-graph-config.js"
import { invalidKnowledgeMapSwitch, resolveKnowledgeMap } from "./knowledge-map-config.js"
import { invalidDossierProviderNamesSwitch } from "./dossier-config.js"

type Env = Readonly<Record<string, string | undefined>>

export const DEVELOPER_API_ENV = "MIRABASE_DEVELOPER_API"
const API_KEY_ENV = "MIRABASE_API_KEY"

/**
 * Rate limit and quota values. The defaults are provisional, so every one can be overridden by an environment variable.
 *
 * - Request rate, retrieval concurrency and per-Space write concurrency are per process: N replicas allow N times as
 *   much.
 * - Quotas and queue limits live in the database and are shared across replicas.
 */
export type DeveloperApiLimits = {
  readonly readRequestsPerMinute: number
  readonly writeRequestsPerMinute: number
  readonly retrievalConcurrency: number
  readonly agentRetrievalConcurrency: number
  /** Concurrent in-flight answers per key. Answers served with the developer API off do not read this setting and stay at one per principal. */
  readonly answerConcurrency: number
  readonly spaceWriteConcurrency: number
  /** How long a write waits for a per-Space write slot before 429. */
  readonly slotWaitMs: number
  /**
   * How long a search or context call waits for one of its principal's retrieval slots before 429. Separate from
   * `slotWaitMs`: a write slot frees in tens of milliseconds, a retrieval slot is held for one model-backed search
   * (hundreds of milliseconds), so one second ran out while the slot ahead was still in use.
   */
  readonly retrievalSlotWaitMs: number
  /**
   * Stored quotas: writes per calendar month and stored bytes, per Space and per tenant. `undefined` means no limit: the
   * open build has none unless the variable sets one, and a hosted deployment without prepaid tokens may set the variable
   * to `0` (`quotaOrUnlimited`). A plan may still apply its own figure (`planLimits`).
   */
  readonly spaceWritesPerMonth: number | undefined
  readonly tenantWritesPerMonth: number | undefined
  readonly spaceStorageBytes: number | undefined
  readonly tenantStorageBytes: number | undefined
  readonly tenantQueuedJobs: number
  /**
   * Total time limit for reading one `/v2` request body, so a slow client cannot hold a connection and memory for long.
   */
  readonly bodyReadTimeoutSeconds: number
  /** Branches. */
  readonly spaceActiveBranches: number
  readonly branchPaths: number
  readonly branchCheckpoints: number
  readonly branchTtlDays: number
  readonly branchReclaimDays: number
  /** Space snapshots: snapshots per Space and files per snapshot. */
  readonly spaceSnapshots: number
  readonly snapshotFiles: number
  /** Export and import: total original bytes per export and bytes per import archive. */
  readonly exportMaxBytes: number
  readonly importMaxBytes: number
  /** Per-tenant count limits (abuse protection under open sign-up): live keys, principals and undeleted Spaces. */
  readonly tenantApiKeys: number
  readonly tenantPrincipals: number
  readonly tenantSpaces: number
  /**
   * How many times the per-key allowance the tenant total is; see `tenantRequestsPerMinute` and
   * `tenantRetrievalConcurrency`.
   */
  readonly tenantRateMultiplier: number
  /** Teams (migration 0116): members, invitations pending at once and invitations sent in 24 hours. */
  readonly teamMembers: number
  readonly teamPendingInvitations: number
  readonly teamInvitationsPerDay: number
  /**
   * Figures of the build's plan policy (`PlanPolicy.figures`, `hosted-seam/plan-policy.ts`), read from the policy's own
   * environment variables. Absent in the open build, whose policy has none. Only the policy reads them.
   */
  readonly planFigures?: PlanFigures
  /**
   * Rate buckets for console sessions (cookies); see `takeConsoleRequest` in `cloud-api/developer-limits.ts`. One page
   * load makes about twenty reads, so the free plan's 120 reads per minute would turn normal browsing into 429s.
   * Session requests do not consume the plan's API allowance: there is one bucket per session and one per account (all
   * sessions together), the latter `CONSOLE_ACCOUNT_SESSIONS` times the former. Billing quotas (storage, writes, model)
   * still apply to console actions.
   */
  readonly consoleReadRequestsPerMinute: number
  readonly consoleWriteRequestsPerMinute: number
  /**
   * Prepaid tokens (`MIRABASE_DEVELOPER_BILLING=on`, `developer-api/billing/`). Present only when the switch is on: the
   * free plan's monthly quotas are then replaced by the token balance (`plans.ts`, `usage-counters.ts`, `model-budget.ts`
   * all branch on it). Absent (switch off) everything behaves and queries exactly as before.
   */
  readonly prepaidBilling?: true
  /**
   * MCP OAuth (`MIRABASE_MCP_OAUTH=on`). When on, the static key limit (`tenantApiKeys`) counts only static keys and
   * MCP connections have their own limit. When off, this key is absent.
   */
  readonly mcpOAuth?: true
}

const GIB = 1024 ** 3

const LIMIT_SETTINGS = {
  // 1,200 since 2026-11-27 (was 600): a single loop on the `fast` tier makes about 43 requests per second and used a
  // minute's allowance in 18 seconds.
  readRequestsPerMinute: ["MIRABASE_DEVELOPER_READ_RPM", 1200],
  writeRequestsPerMinute: ["MIRABASE_DEVELOPER_WRITE_RPM", 120],
  // 8 since (was 2). Measured on the capacity stack: with 2 slots a backend key serving 10 callers at once
  // had 38 % of its searches refused although the task was at a third of one CPU. The per-key request rate
  // (`readRequestsPerMinute`) is what bounds a key's load; 8 in flight is what that rate needs at one second per call,
  // and no more than any key with the agent role already had.
  retrievalConcurrency: ["MIRABASE_DEVELOPER_RETRIEVAL_CONCURRENCY", 8],
  agentRetrievalConcurrency: ["MIRABASE_DEVELOPER_AGENT_RETRIEVAL_CONCURRENCY", 8],
  // A backend key often asks on behalf of several users at once; requests beyond this queue and then get 429. 6 since
  // 2026-11-27 (was 3): with 3 slots and answers of 12 seconds and more, 5 callers on one key had 19 % of their answers
  // refused and 10 callers 79 %.
  answerConcurrency: ["MIRABASE_DEVELOPER_ANSWER_CONCURRENCY", 6],
  spaceWriteConcurrency: ["MIRABASE_DEVELOPER_SPACE_WRITE_CONCURRENCY", 4],
  // How long (ms) a write queues in process when the Space's write slots are full before 429; see
  // `cloud-api/wait-in-line.ts`. 1 means no queueing.
  slotWaitMs: ["MIRABASE_DEVELOPER_SLOT_WAIT_MS", 1000],
  // The same for retrieval slots (search, context). The queue holds four callers per slot, so the last one waits about
  // four retrievals: 5 seconds covers that at the measured 0.5 to 1 second per call. When this is not set, an explicit
  // `MIRABASE_DEVELOPER_SLOT_WAIT_MS` still applies to retrieval, as it did before the two were separate.
  retrievalSlotWaitMs: ["MIRABASE_DEVELOPER_RETRIEVAL_SLOT_WAIT_MS", 5000],
  spaceWritesPerMonth: ["MIRABASE_DEVELOPER_SPACE_WRITES_PER_MONTH", 100_000],
  tenantWritesPerMonth: ["MIRABASE_DEVELOPER_TENANT_WRITES_PER_MONTH", 1_000_000],
  spaceStorageBytes: ["MIRABASE_DEVELOPER_SPACE_STORAGE_BYTES", 10 * GIB],
  tenantStorageBytes: ["MIRABASE_DEVELOPER_TENANT_STORAGE_BYTES", 100 * GIB],
  tenantQueuedJobs: ["MIRABASE_DEVELOPER_TENANT_QUEUED_JOBS", 10_000],
  // A 16 MiB `PUT` takes just over two minutes at 1 Mbit/s; slower clients use multipart upload, whose bytes do not
  // pass through here.
  bodyReadTimeoutSeconds: ["MIRABASE_DEVELOPER_BODY_READ_TIMEOUT_SECONDS", 180],
  spaceActiveBranches: ["MIRABASE_DEVELOPER_SPACE_ACTIVE_BRANCHES", 100],
  branchPaths: ["MIRABASE_DEVELOPER_BRANCH_PATHS", 10_000],
  // Each checkpoint copies every node, so the number of checkpoints must be capped.
  branchCheckpoints: ["MIRABASE_DEVELOPER_BRANCH_CHECKPOINTS", 100],
  branchTtlDays: ["MIRABASE_DEVELOPER_BRANCH_TTL_DAYS", 30],
  branchReclaimDays: ["MIRABASE_DEVELOPER_BRANCH_RECLAIM_DAYS", 7],
  spaceSnapshots: ["MIRABASE_DEVELOPER_SPACE_SNAPSHOTS", 100],
  // Same number as the branch path limit.
  snapshotFiles: ["MIRABASE_DEVELOPER_SNAPSHOT_FILES", 10_000],
  exportMaxBytes: ["MIRABASE_DEVELOPER_EXPORT_MAX_BYTES", 4 * GIB],
  importMaxBytes: ["MIRABASE_DEVELOPER_IMPORT_MAX_BYTES", GIB],
  tenantApiKeys: ["MIRABASE_DEVELOPER_TENANT_API_KEYS", 100],
  tenantPrincipals: ["MIRABASE_DEVELOPER_TENANT_PRINCIPALS", 200],
  // One Space per end user or project is the recommended usage, so this must fit an integrator's user count. Deleting a
  // Space (`DELETE /v2/spaces/{id}`) frees its slot.
  tenantSpaces: ["MIRABASE_DEVELOPER_TENANT_SPACES", 10_000],
  tenantRateMultiplier: ["MIRABASE_DEVELOPER_TENANT_RATE_MULTIPLIER", 10],
  // Each member takes a principal, and the principal limit (200) is shared with agents, so members get a smaller limit
  // of their own. Invitations send something outward, so both the pending count and the daily count are capped against
  // abuse.
  teamMembers: ["MIRABASE_DEVELOPER_TEAM_MEMBERS", 50],
  teamPendingInvitations: ["MIRABASE_DEVELOPER_TEAM_PENDING_INVITATIONS", 20],
  teamInvitationsPerDay: ["MIRABASE_DEVELOPER_TEAM_INVITATIONS_PER_DAY", 100],
  // Console session rates: an interactive page load makes about twenty reads, and this covers paging through several
  // pages; writes come from clicks and are far fewer.
  consoleReadRequestsPerMinute: ["MIRABASE_DEVELOPER_CONSOLE_READ_RPM", 600],
  consoleWriteRequestsPerMinute: ["MIRABASE_DEVELOPER_CONSOLE_WRITE_RPM", 120],
} as const satisfies Record<Exclude<keyof DeveloperApiLimits, "prepaidBilling" | "mcpOAuth" | "planFigures">, readonly [string, number]>

/** Request handling reads these values, so they are on the `engine.env` allowlist; none is a credential. */
export const DEVELOPER_LIMIT_ENV_KEYS = Object.values(LIMIT_SETTINGS).map(([name]) => name)

export type DeveloperApiConfig = {
  readonly deployment: "cloud_developer"
  readonly limits: DeveloperApiLimits
  /** Memory consolidation (dreaming). Parsed only when the developer API is on. */
  readonly memoryDreaming: boolean
  /** D4 (model judgment). Parsed only when both switches above are on; otherwise always false. */
  readonly memoryDreamD4: boolean
  /** Read-only memory views (`memory-graph-config.ts`). Parsed only when the developer API is on. */
  readonly memoryLinking: boolean
  readonly memoryProfile: boolean
  /** The knowledge layer, phase 1 (`knowledge-map-config.ts`). Parsed only when the developer API is on. */
  readonly knowledgeMap: boolean
  /** The experience layer, phase 0: task records (`experience-config.ts`). Parsed only when the developer API is on. */
  readonly experience: boolean
  /**
   * Evidence-based distillation of conversation batches (windowed, typed fields, registered entities). Parsed only when
   * the developer API is on.
   */
  readonly memoryEvidence: boolean
  readonly accountApproval: DeveloperAccountApproval | undefined
  /** How new accounts are activated: `approval`, or `instant`, which activates on sign-up with the free plan. */
  readonly signupMode: DeveloperSignupMode
  /**
   * The root tenant accepted by the operator API (`/v2/operator/*`). Set when approval is on or sign-up is instant;
   * otherwise `undefined` and the operator API is 404. An instant sign-up deployment still needs someone who can
   * suspend accounts and view the funnel.
   */
  readonly operator: DeveloperAccountApproval | undefined
  /** Alert thresholds for cost monitoring (`costs/config.ts`). */
  readonly costMonitoring: CostMonitoringConfig
  /**
   * Channels for notifying the operator (`MIRABASE_OPERATOR_NOTIFY_*`, `costs/operator-notifier.ts`), off by default.
   * Cost alerts and new account notices share them; `bootstrap/operator-notifier.ts` wires them up.
   */
  readonly operatorNotify: OperatorNotifyChannels
  /**
   * Processing events (`MIRABASE_DEVELOPER_PROCESSING_EVENTS`, off by default): the change feed and webhooks gain three
   * events (`searchable`, `processed`, `processing_failed`), and `Prefer: wait` accepts `for=processed` and also
   * applies to upload completion, batch writes, rollback and reprocessing. When off, the change feed, webhooks and
   * `Prefer` are unchanged.
   */
  readonly processingEvents: boolean
  /** MCP v2: switches for toolsets, OAuth and resources; see `resolveMcpV2Config`. */
  readonly mcp: McpV2Config
}

/**
 * The three MCP v2 switches, parsed only when the developer API is on; each accepts only the literal `on` or `off`.
 *
 * - `toolsets` (`MIRABASE_MCP_TOOLSETS`, default on): adds the `/mcp/lean` and `/mcp/full` paths. Responses of `/mcp`
 *   itself to keys stay byte-identical (`mcp-toolsets.test.ts`).
 * - `oauth` (`MIRABASE_MCP_OAUTH`, default off): the authorization server of the hosted build (`cloud-api/mcp-oauth/`).
 *   When off, the discovery documents are 404, the 401 of `/mcp` has no `resource_metadata` and the new tables stay
 *   empty. Requires the console (`MIRABASE_CONSOLE_ORIGIN`); an open build with it on fails at startup.
 * - `resources` (`MIRABASE_MCP_RESOURCES`, defaults to `oauth`): `resources/list`, `resources/read` and
 *   `resources/templates/list`. Turn it off separately only when a client has compatibility problems; `on` has no
 *   effect while `oauth` is off.
 * - `clientSessions` (`MIRABASE_MCP_CLIENT_SESSIONS`, default on): `initialize` on the MCP endpoints is answered with an
 *   `Mcp-Session-Id` that names the client, so that request logs, versions and retrieval traces record which MCP client
 *   made a call (`request-logs/client.ts`). No session state is kept. Turn it off if a client mishandles session ids;
 *   attribution then falls back to the `User-Agent`.
 * - `defaultToolsets` (`MIRABASE_MCP_DEFAULT_TOOLSETS`, default `all`): the toolsets `/mcp` lists to a static key that
 *   sends no `?toolsets=`, such as `core,memory`. Unset or `all` lists every toolset, as before. Needs `toolsets` on,
 *   because the handshake points the agent at `/mcp/full` for the rest. Tools left out can still be called. The names
 *   are checked against `DEVELOPER_MCP_TOOLSETS` when the routes are registered (`developerDefaultToolsets`).
 */
export type McpV2Config = {
  readonly toolsets: boolean
  readonly oauth: boolean
  readonly resources: boolean
  readonly clientSessions: boolean
  /** `undefined`: every toolset (`all`). */
  readonly defaultToolsets?: readonly string[]
}

export const MCP_TOOLSETS_ENV = "MIRABASE_MCP_TOOLSETS"
export const MCP_OAUTH_ENV = "MIRABASE_MCP_OAUTH"
export const MCP_RESOURCES_ENV = "MIRABASE_MCP_RESOURCES"
export const MCP_CLIENT_SESSIONS_ENV = "MIRABASE_MCP_CLIENT_SESSIONS"
export const MCP_DEFAULT_TOOLSETS_ENV = "MIRABASE_MCP_DEFAULT_TOOLSETS"

function onOff(env: Env, name: string, fallback: boolean): boolean {
  const value = env[name]?.trim()
  if (value === undefined || value === "") return fallback
  if (value !== "on" && value !== "off") throw new DeveloperApiConfigurationError(`${name} must be on or off`)
  return value === "on"
}

export function resolveMcpV2Config(env: Env): McpV2Config {
  const toolsets = onOff(env, MCP_TOOLSETS_ENV, true)
  const oauth = onOff(env, MCP_OAUTH_ENV, false)
  const resources = onOff(env, MCP_RESOURCES_ENV, oauth)
  const defaultToolsets = resolveDefaultToolsets(env)
  if (defaultToolsets !== undefined && !toolsets) {
    throw new DeveloperApiConfigurationError(`${MCP_DEFAULT_TOOLSETS_ENV} needs ${MCP_TOOLSETS_ENV}=on`)
  }
  return {
    toolsets, oauth, resources: oauth && resources, clientSessions: onOff(env, MCP_CLIENT_SESSIONS_ENV, true),
    ...(defaultToolsets === undefined ? {} : { defaultToolsets }),
  }
}

/** Unset, empty or `all` is `undefined` (every toolset); otherwise a comma-separated list of lowercase names. */
function resolveDefaultToolsets(env: Env): readonly string[] | undefined {
  const value = env[MCP_DEFAULT_TOOLSETS_ENV]?.trim()
  if (value === undefined || value === "" || value === "all") return undefined
  const names = value.split(",").map((name) => name.trim())
  if (names.some((name) => !/^[a-z]+$/u.test(name))) {
    throw new DeveloperApiConfigurationError(`${MCP_DEFAULT_TOOLSETS_ENV} must be all or a comma-separated list of toolsets`)
  }
  return [...new Set(names)]
}

/**
 * Runtime check for whether MCP OAuth is on (tenant deletion uses it to decide whether to clear those tables). Startup
 * validates the value.
 */
export function mcpOAuthEnabled(env: Env): boolean {
  return developerApiEnabled(env) && env[MCP_OAUTH_ENV]?.trim() === "on"
}

/**
 * - `approval` (default): a new account is pending when approval is on and admitted otherwise, on the `standard` plan.
 * - `instant`: a verified sign-in (GitHub or an email code) is activated at once on the `free` plan, with the quotas of
 *   the build's plan policy. The approval switch is unaffected: if still on, accounts already pending must still be
 *   approved.
 */
export type DeveloperSignupMode = "approval" | "instant"

export type DeveloperAccountApproval = {
  /** The tenant allowed to use the operator API: the one created by `developer-bootstrap`. */
  readonly rootTenant: string
}

/** Messages name only the variable, never its value: startup failure logs tend to be pasted in full. */
export class DeveloperApiConfigurationError extends Error {
  override readonly name = "DeveloperApiConfigurationError"
}

/**
 * Resolves the only switch for the developer API deployment mode. `undefined` means this instance has no developer API.
 *
 * Off by default, and being off must cause no observable difference: this switch is the only boundary between the App
 * line and the developer API, which share one code base. Only the literals `on` and `off` are accepted; `1` or `true`
 * fail at startup instead of silently falling to one side.
 *
 * `MIRABASE_API_KEY` is required here: it alone guards `/metrics`, and a key-only deployment has nothing else in front
 * of it.
 */
export function resolveDeveloperApiConfig(env: Env): DeveloperApiConfig | undefined {
  const value = env[DEVELOPER_API_ENV]?.trim()
  if (value === undefined || value === "" || value === "off") return undefined
  if (value !== "on") throw new DeveloperApiConfigurationError(`${DEVELOPER_API_ENV} must be on or off`)
  const apiKey = env[API_KEY_ENV]?.trim()
  if (apiKey === undefined || apiKey === "") {
    throw new DeveloperApiConfigurationError(`${API_KEY_ENV} is required when ${DEVELOPER_API_ENV} is on`)
  }
  // A malformed webhook encryption key fails at startup; an absent one is valid and disables webhooks.
  resolveWebhookSecretKey(env)
  // Both are read per request; an invalid value fails here, at startup.
  developerAnswerPrompt(env)
  answerDeadlineMs(env)
  answerBudgetTokens(env)
  contextDefaultRender(env)
  const memoryDreaming = resolveMemoryDreaming(env)
  const invalidGraphSwitch = invalidMemoryGraphSwitch(env)
  if (invalidGraphSwitch !== undefined) throw new DeveloperApiConfigurationError(`${invalidGraphSwitch} must be on or off`)
  const invalidKnowledgeSwitch = invalidKnowledgeMapSwitch(env)
  if (invalidKnowledgeSwitch !== undefined) throw new DeveloperApiConfigurationError(`${invalidKnowledgeSwitch} must be on or off`)
  // Read per request by the source dossier (`dossier-config.ts`); an invalid value fails here, at startup.
  const invalidDossierSwitch = invalidDossierProviderNamesSwitch(env)
  if (invalidDossierSwitch !== undefined) throw new DeveloperApiConfigurationError(`${invalidDossierSwitch} must be on or off`)
  // Knowledge topics (`knowledge-topics-config.ts`): read per run, validated here at startup.
  const invalidTopics = invalidKnowledgeTopicsSetting(env)
  if (invalidTopics !== undefined) throw new DeveloperApiConfigurationError(`${invalidTopics} is invalid`)
  if (invalidExperienceSwitch(env)) throw new DeveloperApiConfigurationError(`${EXPERIENCE_ENV} must be on or off`)
  return {
    ...resolveMemoryGraphConfig(env),
    knowledgeMap: resolveKnowledgeMap(env),
    experience: resolveExperience(env),
    deployment: "cloud_developer", limits: resolveDeveloperLimits(env), memoryDreaming,
    memoryDreamD4: memoryDreaming && resolveMemoryDreamD4(env),
    memoryEvidence: resolveMemoryEvidence(env),
    accountApproval: resolveAccountApproval(env),
    signupMode: resolveSignupMode(env),
    operator: resolveOperator(env),
    costMonitoring: resolveCostMonitoringConfig(env),
    operatorNotify: resolveOperatorNotifyChannels(env),
    processingEvents: resolveProcessingEvents(env),
    mcp: resolveMcpV2Config(env),
  }
}

export const DEVELOPER_ANSWER_PROMPT_ENV = "MIRABASE_DEVELOPER_ANSWER_PROMPT"

/**
 * Which system prompt and evidence layout `POST /v2/retrieval/answer` sends to the model: always the short prompt and
 * compact evidence layout written for this API (`SYSTEM_PROMPT_DEVELOPER`, `renderCompactEvidence`).
 *
 * `shared` used to bring back the prompt and layout of the personal app (`SYSTEM_PROMPT_LABELED`, Chinese labels and
 * attribution rules; English questions were answered about 60% in Chinese with it). Since 2026-11-29 the developer API
 * has nothing to do with the App: the value is still accepted, so a task definition that sets it keeps starting, but it
 * no longer applies to `/v2`. Anything else fails at startup with a message naming only the variable.
 */
export function developerAnswerPrompt(env: Env): "developer" {
  const value = env[DEVELOPER_ANSWER_PROMPT_ENV]?.trim()
  if (value === undefined || value === "" || value === "developer" || value === "shared") return "developer"
  throw new DeveloperApiConfigurationError(`${DEVELOPER_ANSWER_PROMPT_ENV} must be developer or shared`)
}

export const ANSWER_DEADLINE_ENV = "MIRABASE_DEVELOPER_ANSWER_DEADLINE_MS"
/** Default end-to-end time for `POST /v2/retrieval/answer` before it returns what it has. */
export const DEFAULT_ANSWER_DEADLINE_MS = 20_000

/**
 * How long `POST /v2/retrieval/answer` may take, from the start of retrieval to the last model call, before it stops the
 * model and answers `status: "abstained"`, `reason: "deadline_exceeded"`, `partial: true`, with the evidence it read
 *.
 * Milliseconds, 1000 to 600000; `off` removes it (only the per-tier retrieval deadline applies, as before). Anything
 * else fails at startup with a message naming only the variable.
 */
export function answerDeadlineMs(env: Env): number | undefined {
  const value = env[ANSWER_DEADLINE_ENV]?.trim()
  if (value === undefined || value === "") return DEFAULT_ANSWER_DEADLINE_MS
  if (value === "off") return undefined
  const parsed = /^[0-9]+$/u.test(value) ? Number(value) : Number.NaN
  if (!Number.isInteger(parsed) || parsed < 1_000 || parsed > 600_000) {
    throw new DeveloperApiConfigurationError(`${ANSWER_DEADLINE_ENV} must be off or milliseconds from 1000 to 600000`)
  }
  return parsed
}

export const ANSWER_BUDGET_ENV = "MIRABASE_DEVELOPER_ANSWER_BUDGET_TOKENS"
/** Default evidence budget of `POST /v2/retrieval/answer` when the request gives no `budget_tokens`. */
export const DEFAULT_ANSWER_BUDGET_TOKENS = 2_500

/**
 * Evidence budget of an answer that does not give `budget_tokens`. A smaller prompt is read faster and the model has
 * less to weigh; the candidate count stays that of the 4,000 budget (`candidateBudgetTokens`), so retrieval looks as
 * wide as before. 500 to 16000, or `legacy` for 4,000; anything else fails at startup.
 */
export function answerBudgetTokens(env: Env): number {
  const value = env[ANSWER_BUDGET_ENV]?.trim()
  if (value === undefined || value === "") return DEFAULT_ANSWER_BUDGET_TOKENS
  if (value === "legacy") return 4_000
  const parsed = /^[0-9]+$/u.test(value) ? Number(value) : Number.NaN
  if (!Number.isInteger(parsed) || parsed < 500 || parsed > 16_000) {
    throw new DeveloperApiConfigurationError(`${ANSWER_BUDGET_ENV} must be legacy or tokens from 500 to 16000`)
  }
  return parsed
}

export const CONTEXT_DEFAULT_RENDER_ENV = "MIRABASE_DEVELOPER_CONTEXT_DEFAULT_RENDER"

/**
 * What `POST /v2/retrieval/context` does when the request has no `render`.
 *
 * - `compact` (default): as `render: "compact"`. The response adds `rendered`, and `budget_tokens` and `tokens_used`
 *   measure that text; without `budget_tokens` the budget is `DEFAULT_COMPACT_CONTEXT_BUDGET_TOKENS`.
 * - `json`: as `render: "json"`, the behavior before 2026-11-25: no `rendered`, the budget measures the JSON response
 *   and defaults to 4,000. A deployment sets it to keep the old default through a notice period.
 *
 * A request that names `render` is never affected. Anything else fails at startup with a message naming only the
 * variable.
 */
export function contextDefaultRender(env: Env): "compact" | "json" {
  const value = env[CONTEXT_DEFAULT_RENDER_ENV]?.trim()
  if (value === undefined || value === "" || value === "compact") return "compact"
  if (value !== "json") throw new DeveloperApiConfigurationError(`${CONTEXT_DEFAULT_RENDER_ENV} must be compact or json`)
  return "json"
}

export const PROCESSING_EVENTS_ENV = "MIRABASE_DEVELOPER_PROCESSING_EVENTS"

/**
 * Same rule as the dreaming switch: depends on the developer API and accepts only the literals `on` and `off`; anything
 * else fails at startup.
 */
function resolveProcessingEvents(env: Env): boolean {
  const value = env[PROCESSING_EVENTS_ENV]?.trim()
  if (value === undefined || value === "" || value === "off") return false
  if (value !== "on") throw new DeveloperApiConfigurationError(`${PROCESSING_EVENTS_ENV} must be on or off`)
  return true
}

/**
 * Runtime check for whether processing events are on: both switches must be the literal `on`.
 * `resolveDeveloperApiConfig` validates the values at startup; with the developer API off this is always false.
 */
export function processingEventsEnabled(env: Env): boolean {
  return developerApiEnabled(env) && env[PROCESSING_EVENTS_ENV]?.trim() === "on"
}

export const DEVELOPER_SIGNUP_MODE_ENV = "MIRABASE_DEVELOPER_SIGNUP_MODE"

/**
 * Accepts only the literals and defaults to `approval`. `instant` requires a root tenant: suspending accounts and
 * viewing the funnel are only possible through the operator API, so startup fails without one.
 */
export function resolveSignupMode(env: Env): DeveloperSignupMode {
  const value = env[DEVELOPER_SIGNUP_MODE_ENV]?.trim()
  if (value === undefined || value === "" || value === "approval") return "approval"
  if (value !== "instant") throw new DeveloperApiConfigurationError(`${DEVELOPER_SIGNUP_MODE_ENV} must be approval or instant`)
  const rootTenant = env[DEVELOPER_ROOT_TENANT_ENV]?.trim()
  if (rootTenant === undefined || rootTenant === "") {
    throw new DeveloperApiConfigurationError(`${DEVELOPER_ROOT_TENANT_ENV} is required when ${DEVELOPER_SIGNUP_MODE_ENV} is instant`)
  }
  return "instant"
}

function resolveOperator(env: Env): DeveloperAccountApproval | undefined {
  const approval = resolveAccountApproval(env)
  if (approval !== undefined) return approval
  if (resolveSignupMode(env) !== "instant") return undefined
  return { rootTenant: env[DEVELOPER_ROOT_TENANT_ENV]?.trim() ?? "" }
}

export const DEVELOPER_ACCOUNT_APPROVAL_ENV = "MIRABASE_DEVELOPER_ACCOUNT_APPROVAL"
export const DEVELOPER_ROOT_TENANT_ENV = "MIRABASE_DEVELOPER_ROOT_TENANT"

/**
 * Called only after `resolveDeveloperApiConfig` finds the developer API on; other deployments never read this variable.
 * The root tenant must be configured explicitly: `developer-bootstrap` can create many tenants, so having no account
 * row does not mean being the owner. Approval without a root tenant leaves nobody able to approve, so startup fails.
 */
function resolveAccountApproval(env: Env): DeveloperAccountApproval | undefined {
  const value = env[DEVELOPER_ACCOUNT_APPROVAL_ENV]?.trim()
  if (value === undefined || value === "" || value === "off") return undefined
  if (value !== "on") throw new DeveloperApiConfigurationError(`${DEVELOPER_ACCOUNT_APPROVAL_ENV} must be on or off`)
  const rootTenant = env[DEVELOPER_ROOT_TENANT_ENV]?.trim()
  if (rootTenant === undefined || rootTenant === "") {
    throw new DeveloperApiConfigurationError(`${DEVELOPER_ROOT_TENANT_ENV} is required when ${DEVELOPER_ACCOUNT_APPROVAL_ENV} is on`)
  }
  return { rootTenant }
}

export const MEMORY_DREAMING_ENV = "MIRABASE_MEMORY_DREAMING"

/**
 * Deployment switch for memory consolidation (dreaming), off by default. It depends on the developer API: it is read
 * only after `resolveDeveloperApiConfig` finds that on, so other deployments that set it are unaffected. Only the
 * literals `on` and `off` are accepted; anything else fails at startup with a message naming only the variable.
 */
function resolveMemoryDreaming(env: Env): boolean {
  const value = env[MEMORY_DREAMING_ENV]?.trim()
  if (value === undefined || value === "" || value === "off") return false
  if (value !== "on") throw new DeveloperApiConfigurationError(`${MEMORY_DREAMING_ENV} must be on or off`)
  return true
}

export const MEMORY_EVIDENCE_ENV = "MIRABASE_MEMORY_EVIDENCE"

/**
 * Deployment switch for evidence-based distillation of conversation batches, off by default. Same rule as the dreaming
 * switch: read only when the developer API is on, accepts only the literals `on` and `off`, and anything else fails at
 * startup with a message naming only the variable.
 *
 * Do not reuse `MIRABASE_AML_RECALL_PROFILE`: developer API instances must not carry evaluation adapter configuration, and that
 * profile links attribute revision edges per tenant, which does not fit `/v2` where a tenant has several Spaces.
 */
function resolveMemoryEvidence(env: Env): boolean {
  const value = env[MEMORY_EVIDENCE_ENV]?.trim()
  if (value === undefined || value === "" || value === "off") return false
  if (value !== "on") throw new DeveloperApiConfigurationError(`${MEMORY_EVIDENCE_ENV} must be on or off`)
  return true
}

export const MEMORY_DREAM_D4_ENV = "MIRABASE_MEMORY_DREAM_D4"
export const MEMORY_DREAM_D4_TOKENS_ENV = "MIRABASE_MEMORY_DREAM_D4_TOKENS_PER_RUN"
export const MEMORY_DREAM_D4_RATE_ENV = "MIRABASE_MEMORY_DREAM_D4_RATE_PER_HOUR"

/** Limit on estimated tokens per run. */
export const MEMORY_DREAM_D4_TOKENS_DEFAULT = 100_000
const MEMORY_DREAM_D4_TOKENS_MIN = 1_000
const MEMORY_DREAM_D4_TOKENS_MAX = 2_000_000

/**
 * Limit on model calls per tenant per hour: counts only `dream` usage rows, separate from the distillation limit
 * `MIRABASE_DISTILL_TENANT_RATE_PER_HOUR`.
 */
export const MEMORY_DREAM_D4_RATE_DEFAULT = 120
const MEMORY_DREAM_D4_RATE_MIN = 1
const MEMORY_DREAM_D4_RATE_MAX = 1_000_000

/**
 * Deployment switch for D4: whether this deployment pays for model calls in D4. It depends on the dreaming switch and
 * is parsed only when both earlier switches are on. A bad value fails at startup with a message naming only the
 * variable. The token limit is validated only when D4 is on.
 */
function resolveMemoryDreamD4(env: Env): boolean {
  const value = env[MEMORY_DREAM_D4_ENV]?.trim()
  if (value === undefined || value === "" || value === "off") return false
  if (value !== "on") throw new DeveloperApiConfigurationError(`${MEMORY_DREAM_D4_ENV} must be on or off`)
  memoryDreamD4TokensPerRun(env)
  memoryDreamD4RatePerHour(env)
  return true
}

/** Validated once at startup by `resolveMemoryDreamD4`; at runtime the executor reads it from `engine.env`. */
export function memoryDreamD4TokensPerRun(env: Env): number {
  const raw = env[MEMORY_DREAM_D4_TOKENS_ENV]?.trim()
  if (raw === undefined || raw === "") return MEMORY_DREAM_D4_TOKENS_DEFAULT
  const value = /^[1-9]\d*$/.test(raw) ? Number(raw) : Number.NaN
  if (!Number.isSafeInteger(value) || value < MEMORY_DREAM_D4_TOKENS_MIN || value > MEMORY_DREAM_D4_TOKENS_MAX) {
    throw new DeveloperApiConfigurationError(`${MEMORY_DREAM_D4_TOKENS_ENV} must be an integer between 1000 and 2000000`)
  }
  return value
}

/** Validated once at startup by `resolveMemoryDreamD4`; at runtime the cost gate reads it from `engine.env`. */
export function memoryDreamD4RatePerHour(env: Env): number {
  const raw = env[MEMORY_DREAM_D4_RATE_ENV]?.trim()
  if (raw === undefined || raw === "") return MEMORY_DREAM_D4_RATE_DEFAULT
  const value = /^[1-9]\d*$/.test(raw) ? Number(raw) : Number.NaN
  if (!Number.isSafeInteger(value) || value < MEMORY_DREAM_D4_RATE_MIN || value > MEMORY_DREAM_D4_RATE_MAX) {
    throw new DeveloperApiConfigurationError(`${MEMORY_DREAM_D4_RATE_ENV} must be an integer between 1 and 1000000`)
  }
  return value
}

/**
 * All console sessions of one account together get at most this many times the per-session allowance: enough for
 * several browsers and tabs, without growing with the number of sessions.
 */
export const CONSOLE_ACCOUNT_SESSIONS = 3

/**
 * Per-minute allowance of console sessions: `session` is one session's bucket and `account` is the bucket for all
 * sessions of the account.
 */
export function consoleRequestsPerMinute(limits: DeveloperApiLimits, rateClass: "read" | "write", scope: "session" | "account"): number {
  const perSession = rateClass === "read" ? limits.consoleReadRequestsPerMinute : limits.consoleWriteRequestsPerMinute
  return scope === "session" ? perSession : perSession * CONSOLE_ACCOUNT_SESSIONS
}

/** Tenant-wide requests per minute (the outer bucket): the number of keys does not raise it. */
export function tenantRequestsPerMinute(limits: DeveloperApiLimits, rateClass: "read" | "write"): number {
  return (rateClass === "read" ? limits.readRequestsPerMinute : limits.writeRequestsPerMinute) * limits.tenantRateMultiplier
}

/** Tenant-wide retrieval concurrency, based on the widest tier (agent). */
export function tenantRetrievalConcurrency(limits: DeveloperApiLimits): number {
  return limits.agentRetrievalConcurrency * limits.tenantRateMultiplier
}

export const WEBHOOK_SECRET_KEY_ENV = "MIRABASE_DEVELOPER_WEBHOOK_SECRET_KEY"

/**
 * Resolves the key that encrypts webhook signing secrets: 32 bytes in base64 or base64url. Returns `undefined` when the
 * developer API is off, and also when it is on without a key: webhook write endpoints then answer 503, the worker does
 * not deliver, and everything else works. A value that is not 32 bytes fails at startup instead of being treated as
 * absent. It is a credential and stays out of `engine.env`.
 */
export function resolveWebhookSecretKey(env: Env): Buffer | undefined {
  if (!developerApiEnabled(env)) return undefined
  const raw = env[WEBHOOK_SECRET_KEY_ENV]?.trim()
  if (raw === undefined || raw === "") return undefined
  const key = /^[A-Za-z0-9+/_-]{43}=?$/u.test(raw) ? Buffer.from(raw, "base64") : Buffer.alloc(0)
  if (key.length !== 32) throw new DeveloperApiConfigurationError(`${WEBHOOK_SECRET_KEY_ENV} must be 32 bytes in base64`)
  return key
}

/** A positive integer, or `off` for no limit (`undefined`). Anything else fails at startup, like `positiveInteger`. */
function positiveIntegerOrOff(env: Env, name: string, fallback: number): number | undefined {
  return env[name]?.trim() === "off" ? undefined : positiveInteger(env, name, fallback)
}

/**
 * A stored quota (monthly writes, stored bytes): a positive integer, or `0` for no limit (`undefined`). `0` is refused
 * while prepaid tokens are on (`MIRABASE_DEVELOPER_BILLING=on`, the hosted service): there the quotas protect a shared
 * service, and a stray `0` must fail at startup instead of lifting them. Anything else fails like `positiveInteger`.
 *
 * Unset, the open build has no limit and no metering (usage is still counted), and the hosted build keeps `fallback`.
 * The edition decides, not the billing switch: a hosted deployment with prepaid tokens off still serves many accounts
 * from one database, and the switch flipping off must not lift its limits without a word.
 */
function quotaOrUnlimited(env: Env, name: string, fallback: number, edition: SchemaBuild["edition"]): number | undefined {
  const raw = env[name]?.trim()
  if ((raw === undefined || raw === "") && edition === "open") return undefined
  if (raw !== "0") return positiveInteger(env, name, fallback)
  if (developerBillingEnabled(env)) {
    throw new DeveloperApiConfigurationError(`${name} must be a positive integer while ${DEVELOPER_BILLING_ENV} is on; 0 (no limit) is for deployments without prepaid tokens`)
  }
  return undefined
}

function positiveInteger(env: Env, name: string, fallback: number): number {
  const raw = env[name]?.trim()
  if (raw === undefined || raw === "") return fallback
  const value = /^[1-9]\d*$/.test(raw) ? Number(raw) : Number.NaN
  if (!Number.isSafeInteger(value)) throw new DeveloperApiConfigurationError(`${name} must be a positive integer`)
  return value
}

/**
 * Validated once at startup by `resolveDeveloperApiConfig`. A bad value fails instead of falling back to the default: a
 * mistyped quota would silently lift a limit. Not called when the developer API is off. `edition` is the build's
 * (`schemaBuild()`); tests pass the other one to see its stored-quota defaults.
 */
export function resolveDeveloperLimits(env: Env, edition: SchemaBuild["edition"] = schemaBuild().edition): DeveloperApiLimits {
  const read = ([name, fallback]: readonly [string, number]): number => positiveInteger(env, name, fallback)
  // The plan policy's own figures, parsed with the same rules: a bad value fails here too.
  const planFigures = planPolicy().figures({
    positiveInteger: (name, fallback) => positiveInteger(env, name, fallback),
    positiveIntegerOrOff: (name, fallback) => positiveIntegerOrOff(env, name, fallback),
  })
  return {
    readRequestsPerMinute: read(LIMIT_SETTINGS.readRequestsPerMinute),
    writeRequestsPerMinute: read(LIMIT_SETTINGS.writeRequestsPerMinute),
    retrievalConcurrency: read(LIMIT_SETTINGS.retrievalConcurrency),
    agentRetrievalConcurrency: read(LIMIT_SETTINGS.agentRetrievalConcurrency),
    answerConcurrency: read(LIMIT_SETTINGS.answerConcurrency),
    spaceWriteConcurrency: read(LIMIT_SETTINGS.spaceWriteConcurrency),
    slotWaitMs: read(LIMIT_SETTINGS.slotWaitMs),
    retrievalSlotWaitMs: positiveInteger(
      env, LIMIT_SETTINGS.retrievalSlotWaitMs[0],
      env[LIMIT_SETTINGS.slotWaitMs[0]]?.trim() ? read(LIMIT_SETTINGS.slotWaitMs) : LIMIT_SETTINGS.retrievalSlotWaitMs[1],
    ),
    spaceWritesPerMonth: quotaOrUnlimited(env, ...LIMIT_SETTINGS.spaceWritesPerMonth, edition),
    tenantWritesPerMonth: quotaOrUnlimited(env, ...LIMIT_SETTINGS.tenantWritesPerMonth, edition),
    spaceStorageBytes: quotaOrUnlimited(env, ...LIMIT_SETTINGS.spaceStorageBytes, edition),
    tenantStorageBytes: quotaOrUnlimited(env, ...LIMIT_SETTINGS.tenantStorageBytes, edition),
    tenantQueuedJobs: read(LIMIT_SETTINGS.tenantQueuedJobs),
    bodyReadTimeoutSeconds: read(LIMIT_SETTINGS.bodyReadTimeoutSeconds),
    spaceActiveBranches: read(LIMIT_SETTINGS.spaceActiveBranches),
    branchPaths: read(LIMIT_SETTINGS.branchPaths),
    branchCheckpoints: read(LIMIT_SETTINGS.branchCheckpoints),
    branchTtlDays: read(LIMIT_SETTINGS.branchTtlDays),
    branchReclaimDays: read(LIMIT_SETTINGS.branchReclaimDays),
    spaceSnapshots: read(LIMIT_SETTINGS.spaceSnapshots),
    snapshotFiles: read(LIMIT_SETTINGS.snapshotFiles),
    exportMaxBytes: read(LIMIT_SETTINGS.exportMaxBytes),
    importMaxBytes: read(LIMIT_SETTINGS.importMaxBytes),
    tenantApiKeys: read(LIMIT_SETTINGS.tenantApiKeys),
    tenantPrincipals: read(LIMIT_SETTINGS.tenantPrincipals),
    tenantSpaces: read(LIMIT_SETTINGS.tenantSpaces),
    tenantRateMultiplier: read(LIMIT_SETTINGS.tenantRateMultiplier),
    teamMembers: read(LIMIT_SETTINGS.teamMembers),
    teamPendingInvitations: read(LIMIT_SETTINGS.teamPendingInvitations),
    teamInvitationsPerDay: read(LIMIT_SETTINGS.teamInvitationsPerDay),
    consoleReadRequestsPerMinute: read(LIMIT_SETTINGS.consoleReadRequestsPerMinute),
    consoleWriteRequestsPerMinute: read(LIMIT_SETTINGS.consoleWriteRequestsPerMinute),
    // Off adds no key at all: the limits object is the same as before the switch existed.
    ...(developerBillingEnabled(env) ? { prepaidBilling: true as const } : {}),
    ...(mcpOAuthEnabled(env) ? { mcpOAuth: true as const } : {}),
    ...(planFigures === undefined ? {} : { planFigures }),
  }
}

export const DEVELOPER_BILLING_ENV = "MIRABASE_DEVELOPER_BILLING"

/**
 * The prepaid-tokens switch (`developer-api/billing/`). Literal `on` / `off`, default off, like every switch on this
 * line: anything else fails at start-up instead of silently landing on one side. Read from `engine.env` at run time
 * (it is in the whitelist, it is not a credential); the provider credentials it needs are checked once at start-up
 * by `resolveBillingConfig` and never enter `engine.env`.
 */
export function developerBillingEnabled(env: Env): boolean {
  const value = env[DEVELOPER_BILLING_ENV]?.trim()
  if (value === undefined || value === "" || value === "off") return false
  if (value !== "on") throw new DeveloperApiConfigurationError(`${DEVELOPER_BILLING_ENV} must be on or off`)
  return true
}

/**
 * Runtime check on the write path for whether the developer API is on. Only the literal `on` counts:
 * `resolveDeveloperApiConfig` validates the value at startup, and the `engine.env` read here lacks `MIRABASE_API_KEY`,
 * so that validation cannot run here.
 */
export function developerApiEnabled(env: Env): boolean {
  return env[DEVELOPER_API_ENV]?.trim() === "on"
}

/**
 * Runtime check for whether dreaming is on: both switches must be the literal `on`. `resolveDeveloperApiConfig`
 * validates the values at startup; with the developer API off this is always false.
 */
export function memoryDreamingEnabled(env: Env): boolean {
  return developerApiEnabled(env) && env[MEMORY_DREAMING_ENV]?.trim() === "on"
}

/**
 * Runtime check for whether evidence-based distillation of conversation batches is on: both switches must be the
 * literal `on`. `resolveDeveloperApiConfig` validates the values at startup; with the developer API off this is always
 * false.
 */
export function memoryEvidenceEnabled(env: Env): boolean {
  return developerApiEnabled(env) && env[MEMORY_EVIDENCE_ENV]?.trim() === "on"
}

/**
 * Runtime check for whether D4 is on: all three switches (developer API, dreaming, D4) must be the literal `on`.
 * `resolveDeveloperApiConfig` validates the values at startup; if either of the first two is off this is always false.
 */
export function memoryDreamD4Enabled(env: Env): boolean {
  return memoryDreamingEnabled(env) && env[MEMORY_DREAM_D4_ENV]?.trim() === "on"
}
