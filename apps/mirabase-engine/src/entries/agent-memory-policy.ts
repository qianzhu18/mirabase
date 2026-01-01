import type { Transaction } from "@mirabase/database"
import type { WriteActor } from "../authority/write-authority.js"
import { AGENT_ROLE, type AuthContext } from "../access/auth/model.js"
import { EngineError } from "../engine-error.js"
import { newId } from "../ids.js"
import { versionAuthorship } from "./version-metadata.js"

export type AgentMemoryKind = "preference" | "decision" | "progress"
export type AgentMemoryMetadata = { readonly memoryKind?: AgentMemoryKind; readonly memoryScope?: string }

/**
 * Returns the agent identity whose private memories this request may see: the grant id for a personal delegation, the
 * principal id for a key bound to an agent principal. Only key roles count; an agent-role principal signed in through
 * OIDC keeps the existing rule.
 */
export function agentMemoryRef(auth: AuthContext): string | undefined {
  if (auth.delegation !== undefined) return auth.delegation.grant_id
  return auth.api_key !== undefined && auth.roles.includes(AGENT_ROLE) ? auth.principal_id : undefined
}

export function agentGrantBoundary(auth: AuthContext): { readonly agentGrantId?: string } {
  const agentGrantId = agentMemoryRef(auth)
  return agentGrantId === undefined ? {} : { agentGrantId }
}

/** Private memory adds a predicate to the existing content SQL, never a second read path. */
export function agentMemoryVisibilitySql(alias: string, params: unknown[], principalId?: string, agentRef?: string): string {
  const publicMemory = `(${alias}.memory_scope IS NULL OR ${alias}.memory_scope = 'project')`
  if (agentRef !== undefined) return `(${publicMemory} OR ${alias}.memory_scope = $${params.push(`agent:${agentRef}`)})`
  if (principalId === undefined) return publicMemory
  return `(${publicMemory} OR EXISTS (SELECT 1 FROM collections memory_owner
    WHERE memory_owner.tenant = ${alias}.tenant AND memory_owner.id = ${alias}.collection_id
      AND memory_owner.owner_principal_id = $${params.push(principalId)}))`
}

export function contextContentKindsSql(alias: string, include: readonly string[] = ["passages"]): string {
  const parts = []
  if (include.includes("passages")) parts.push(`(${alias}.memory_kind IS NULL AND ${alias}.source_type <> 'agent_profile')`)
  if (include.includes("memory")) parts.push(`${alias}.memory_kind IS NOT NULL`)
  if (include.includes("agent_profile")) parts.push(`${alias}.source_type = 'agent_profile'`)
  return parts.length === 0 ? "FALSE" : `(${parts.join(" OR ")})`
}

export async function ensureAgentFolder(tx: Transaction, tenant: string, spaceId: string, key: string, name: string, parent?: string): Promise<string> {
  const row = (await tx.query<{ id: string }>(`INSERT INTO folders (id,tenant,collection_id,name,parent_id,system_key)
    VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (tenant,collection_id,system_key) WHERE system_key IS NOT NULL
    DO UPDATE SET system_key = EXCLUDED.system_key RETURNING id`, [newId("fld"), tenant, spaceId, name, parent ?? null, key])).rows[0]!
  return row.id
}

/** Runs under the Entry/Space write locks; the authenticated actor supplies ownership. */
export async function attachAgentMemory(tx: Transaction, input: {
  readonly tenant: string; readonly spaceId: string; readonly entryId: string; readonly sourceType: string
  readonly metadata?: AgentMemoryMetadata; readonly actor?: WriteActor
}): Promise<void> {
  const { memoryKind, memoryScope } = input.metadata ?? {}
  const profile = input.sourceType === "agent_profile"
  if (memoryKind === undefined && memoryScope === undefined && !profile) return
  const author = versionAuthorship(input.actor)
  if (profile && (author.kind === "agent" || memoryScope?.startsWith("agent:") !== true || memoryKind !== undefined)) {
    throw new EngineError("forbidden", 403, "Agent profiles are written by the owner for one grant")
  }
  if (!profile && (memoryKind === undefined || memoryScope === undefined)) {
    throw new EngineError("validation_error", 422, "memory_kind and memory_scope must be supplied together")
  }
  if (author.kind === "agent" && memoryScope !== "project" && memoryScope !== `agent:${author.ref}`) {
    throw new EngineError("not_found", 404, "Memory scope not found")
  }
  if (author.kind !== "agent" && input.actor !== undefined) {
    const owner = await tx.query("SELECT id FROM collections WHERE tenant = $1 AND id = $2 AND owner_principal_id = $3",
      [input.tenant, input.spaceId, input.actor.principalId])
    if (owner.rows.length === 0) throw new EngineError("forbidden", 403, "Only the owner can manage Agent memory")
  }
  const root = await ensureAgentFolder(tx, input.tenant, input.spaceId, "agents", "Agent")
  const key = memoryScope === "project" ? "project-memory" : memoryScope!
  const folder = await ensureAgentFolder(tx, input.tenant, input.spaceId, key,
    memoryScope === "project" ? "项目记忆" : memoryScope!.slice(6), root)
  await tx.query("UPDATE entries SET memory_kind = $2, memory_scope = $3 WHERE id = $1", [input.entryId, memoryKind ?? null, memoryScope])
  await tx.query("INSERT INTO entry_folders (tenant,entry_id,folder_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING", [input.tenant, input.entryId, folder])
}


/** Metadata lifecycle only. Token revocation remains with the grant's authenticating authority. */
export async function disconnectAgentFolder(tx: Transaction, tenant: string, spaceId: string, grantId: string): Promise<void> {
  const folder = await tx.query("SELECT id FROM folders WHERE tenant = $1 AND collection_id = $2 AND system_key = $3 FOR UPDATE",
    [tenant, spaceId, `agent:${grantId}`])
  if (folder.rows.length === 0) return
  const root = await ensureAgentFolder(tx, tenant, spaceId, "disconnected-agents", "已断开的 Agent")
  await tx.query("UPDATE folders SET parent_id = $4, agent_disconnected = TRUE WHERE tenant = $1 AND collection_id = $2 AND system_key = $3",
    [tenant, spaceId, `agent:${grantId}`, root])
}
