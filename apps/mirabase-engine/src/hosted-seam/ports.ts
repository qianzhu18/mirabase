import type { Db, Queryable, Transaction } from "@mirabase/database"

import type { OperatorNotifier } from "../costs/operator-notifier.js"
import type { Engine } from "../engine.js"
import type { DeveloperApiLimits } from "../developer-api/config.js"
import type { ProviderSpendGate } from "../lifecycle/provider-call-events.js"

/**
 * The hosted seam, deep half: what the hosted service adds below the HTTP composition —
 * prepaid tokens, usage control, account closure, product analytics — reached by open code through this one registry
 * instead of importing hosted-only modules. The HTTP half (console, team, operator and billing routes and middleware)
 * is `cloud-api/hosted-extension.ts`.
 *
 * The hosted build installs the ports once, when `app.ts` is loaded; every engine entry
 * of the hosted image (`server.ts`, the app factory the hosted test setup registers) loads it before it builds an
 * engine. The open build has no hosted-only modules and installs nothing: each port then has the open behaviour, which
 * is the hosted behaviour with the feature off. A port that only exists with prepaid tokens on (`billing`) is never
 * reached without them, and turning them on in a build without the ports fails at start (`app-shell.ts`); a call that
 * still got there fails with `HostedBuildRequiredError` rather than silently not charging.
 *
 * Every port is read at call time, never at module load: modules are evaluated before `app.ts` installs the ports.
 */

/** An operator notification on its way to the email channel. */
export type OperatorEmailMessage = { readonly to: string; readonly subject: string; readonly text: string }

/** Columns a closed account's tombstone carries into the month of the account that re-registered (account closure). */
export type CarriedUsageColumn = "writes_used" | "model_tokens_used" | "model_spend_micro_usd"

/** Product analytics events of the hosted sign-up funnel. The open build records none of them. */
export const PRODUCT_EVENTS = [
  "signup_started",
  "signup_blocked",
  "signup_completed",
  "first_key_created",
  "first_request",
  "first_write",
  "first_search",
  "first_answer_succeeded",
  "first_mcp_connection",
  "client_identified",
  "onboarding_step_viewed",
  "quota_hit",
  "weekly_active",
  "daily_active",
  "weekly_retrieval",
  "knowledge_repo_connected",
  "knowledge_repo_query",
] as const
export type ProductEvent = (typeof PRODUCT_EVENTS)[number]
export type ProductEventValue = string | number | boolean
export type ProductEventProperties = Readonly<Record<string, ProductEventValue>>

export type ProductEventInput = {
  readonly tenant: string | null
  readonly event: ProductEvent
  readonly properties?: ProductEventProperties
  /** At most one row per tenant and key. */
  readonly dedupeKey?: string
}

/** A key's token limit and usage (usage control), merged into the API key view when prepaid tokens are on. */
export type KeyTokenFigures = {
  readonly token_limit?: { readonly tokens: number; readonly period: "monthly" | "total" }
  readonly token_usage: { readonly month_tokens: number; readonly total_tokens: number }
}

/** One run of the hosted billing chores on the worker's retention timer, with its operator channel bound. */
export type BillingSweepRunner = (engine: Engine, signal: AbortSignal) => Promise<void>

export type HostedPorts = {
  /**
   * The usage a re-registered account carries over from its closed predecessor this month, as an SQL expression of the
   * tenant placeholder `tenant` (account closure). Open: `0`.
   */
  readonly carriedUsageSql: (column: CarriedUsageColumn, tenant: string) => string
  readonly productEvents: {
    /** Never throws and never waits on anything outside the database. */
    readonly record: (db: Queryable, input: ProductEventInput) => Promise<void>
    readonly answerSucceeded: (
      engine: Pick<Engine, "db" | "env">, tenantId: string, input: { readonly citations: number; readonly streamed: boolean },
    ) => Promise<void>
  }
  /**
   * Requests that only shrink what an account stores are exempt from prepaid-token charges and balance checks; open
   * code enters and leaves that scope through these two (the billing code reads it). Open: run as is.
   */
  readonly shrinking: {
    readonly run: <T>(tenant: string, run: () => Promise<T>) => Promise<T>
    readonly outside: <T>(run: () => T) => T
  }
  readonly retention: {
    readonly sweepProductEvents: (engine: Pick<Engine, "db" | "env">, input: { readonly signal?: AbortSignal }) => Promise<number>
    /** Console sign-in traces: used login codes, failed verifications, expired sessions. */
    readonly sweepConsoleLoginTraces: (engine: Pick<Engine, "db" | "env">, input: { readonly signal?: AbortSignal }) => Promise<number>
    readonly sweepClosedAccounts: (db: Queryable) => Promise<{ readonly tombstones: number; readonly ledgerRows: number }>
    /** The billing chores; `runner` is the worker's (with its operator channel), absent on a path that has none. */
    readonly sweepBilling: (engine: Engine, signal: AbortSignal) => Promise<void>
    readonly billingSweepRunner: (env: Readonly<Record<string, string | undefined>>, notifier: OperatorNotifier | undefined) => BillingSweepRunner
    /** MCP OAuth: expired authorization requests, codes, tokens and unused client registrations (only with `MIRABASE_MCP_OAUTH=on`). */
    readonly sweepMcpOAuth?: (engine: Pick<Engine, "db">) => Promise<number>
  }
  /** Background services of the worker process (prepaid-token alerts). `undefined` when there is nothing to run. */
  readonly startWorkerServices: (engine: Engine, env: Readonly<Record<string, string | undefined>>) => { stop(): void } | undefined
  /** `MIRABASE_EMAIL_DELIVERY=log` is honoured for operator email (the hosted build allows it only with a local console). */
  readonly operatorEmailLogDelivery: (env: Readonly<Record<string, string | undefined>>) => boolean
  /**
   * Lays an operator notification email out in the hosted service's email template and adds the HTML alternative.
   * The open build has no template: it sends the notification as plain text, as written.
   */
  readonly operatorEmail?: (message: OperatorEmailMessage) => OperatorEmailMessage & { readonly html: string }
  /** Prepaid tokens and usage control. Only reached when `MIRABASE_DEVELOPER_BILLING=on`. */
  readonly billing: {
    readonly chargeWrites: (tx: Transaction, tenant: string, writes: number, spaceId?: string) => Promise<void>
    /** `limits` carries the free storage allowance (`planFigures`, read by the hosted plan policy). */
    readonly assertStorageGrowthCovered: (tx: Transaction, tenant: string, limits: Pick<DeveloperApiLimits, "planFigures">) => Promise<void>
    readonly assertWriteBalance: (db: Queryable, tenant: string, writes: number) => Promise<void>
    readonly assertKeyMayIssueKeys: (q: Queryable, tenant: string, keyId: string) => Promise<void>
    readonly carryKeyLimitOnRotation: (
      tx: Transaction, tenant: string, input: { readonly fromKeyId: string; readonly toKeyId: string; readonly actor: string },
    ) => Promise<void>
    readonly readKeyTokenFigures: (q: Queryable, tenant: string, keyIds: readonly string[]) => Promise<ReadonlyMap<string, KeyTokenFigures>>
    /**
     * The prepaid branch of `assertModelBudgetRoom`: 402 when the balance, the key's limit, the budget or (for an account
     * with only grant tokens) the daily grant cap (one of the hosted `planFigures`) has no room.
     */
    readonly assertModelRoom: (db: Queryable, tenantId: string, limits: Pick<DeveloperApiLimits, "planFigures">) => Promise<void>
    readonly createModelCallGate: (db: Db, limits: Pick<DeveloperApiLimits, "planFigures">) => ProviderSpendGate
  }
}

export class HostedBuildRequiredError extends Error {
  constructor(feature: string) {
    super(`${feature} is part of the hosted service and is not in this build`)
    this.name = "HostedBuildRequiredError"
  }
}

let installed: HostedPorts | undefined

/** The hosted build calls this once, when `app.ts` is loaded. Installing a second, different set is a wiring error. */
export function installHostedPorts(ports: HostedPorts): void {
  if (installed !== undefined && installed !== ports) throw new Error("hosted ports are already installed")
  installed = ports
}

/** The hosted ports, or `undefined` in the open build. */
export function hostedPorts(): HostedPorts | undefined {
  return installed
}

/** For code that only runs with a hosted feature on: the ports, or a loud failure instead of a silent no-op. */
export function requireHostedPorts(feature: string): HostedPorts {
  if (installed === undefined) throw new HostedBuildRequiredError(feature)
  return installed
}

/** `carriedUsageSql` of the hosted build, `0` in the open build. */
export function carriedUsageSql(column: CarriedUsageColumn, tenant: string): string {
  return installed?.carriedUsageSql(column, tenant) ?? "0"
}

/** Product analytics: recorded by the hosted build, nothing in the open build. */
export async function recordProductEvent(db: Queryable, input: ProductEventInput): Promise<void> {
  await installed?.productEvents.record(db, input)
}

export async function runShrinkingRequest<T>(tenant: string, run: () => Promise<T>): Promise<T> {
  return installed === undefined ? run() : installed.shrinking.run(tenant, run)
}

export function outsideShrinking<T>(run: () => T): T {
  return installed === undefined ? run() : installed.shrinking.outside(run)
}
