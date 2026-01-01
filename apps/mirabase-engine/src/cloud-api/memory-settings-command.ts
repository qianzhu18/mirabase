import { z } from "zod"

import { guardTenantLifecycleWrite } from "../db/tenant-lifecycle-fence.js"
import { memoryDreamD4Enabled } from "../developer-api/config.js"
import {
  MEMORY_D4_MODES, MEMORY_DORMANCY_MODES, MEMORY_DREAMING_MODES, readMemorySettings, writeMemorySettings, type MemorySettingsRecord,
  type MemorySettingsScope,
} from "../dreaming/settings.js"
import type { Engine } from "../engine.js"
import { recordGovernanceEvent } from "../access/access-events.js"
import { seesDeploymentState } from "./memory-processing.js"
import type { AuthContext } from "../access/auth/index.js"
import { assertDelegatedSpaces } from "./delegation-bounds.js"
import { beginOptionalIdempotentCommand, completeOptionalIdempotentCommand } from "../requests/idempotency.js"
import { lockOwnedSpace } from "./space-statements.js"
import { spaceWriteTransaction } from "./space-write-transaction.js"
import { scopeEngine } from "../access/tenant-scope.js"

/**
 * Shapes of `GET/PATCH /v2/spaces/{s}/memory/settings` and the command that updates the settings. Table access is in
 * `dreaming/settings.ts`.
 *
 * Update order: write authority (key `FOR SHARE`, inside `lockOwnedSpace`), Space `FOR UPDATE` (owner only),
 * idempotency, settings row. The governance event `memory.settings.update` is written after the idempotent-replay
 * check, in the same transaction as the change.
 */

/** All fields are optional but at least one is required; omitted fields keep their value. */
export const UpdateMemorySettingsRequestSchema = z.object({
  memory_dreaming: z.enum(MEMORY_DREAMING_MODES, {
    error: () => "memory_dreaming is off or propose; auto is not available yet",
  }).optional(),
  dormancy: z.enum(MEMORY_DORMANCY_MODES, { error: () => "dormancy is report or apply" }).optional(),
  d4: z.enum(MEMORY_D4_MODES, { error: () => "d4 is off, shadow or propose" }).optional(),
}).strict().refine((body) => body.memory_dreaming !== undefined || body.dormancy !== undefined || body.d4 !== undefined, {
  message: "give memory_dreaming, dormancy or d4", path: ["memory_dreaming"],
})

export const DeveloperMemorySettingsSchema = z.object({
  space_id: z.string(),
  memory_dreaming: z.enum(MEMORY_DREAMING_MODES),
  dormancy: z.enum(MEMORY_DORMANCY_MODES),
  d4: z.enum(MEMORY_D4_MODES),
  /**
   * Whether this deployment can actually call the model (D4 deployment switch on and model configured). When false, no
   * `d4` setting calls the model. It reveals deployment configuration, so only callers who pass `seesDeploymentState`
   * receive it.
   */
  d4_available: z.boolean().optional(),
  updated_at: z.string().optional(),
  updated_by_principal_id: z.string().optional(),
}).strict()

export type DeveloperMemorySettings = Readonly<z.infer<typeof DeveloperMemorySettingsSchema>>

function developerMemorySettings(engine: Engine, record: MemorySettingsRecord, auth: AuthContext): DeveloperMemorySettings {
  return {
    space_id: record.spaceId,
    memory_dreaming: record.mode,
    dormancy: record.dormancy,
    d4: record.d4,
    ...(seesDeploymentState(auth) ? { d4_available: memoryDreamD4Enabled(engine.env) && engine.dreamJudge.configured } : {}),
    ...(record.updatedAt === undefined ? {} : { updated_at: record.updatedAt }),
    ...(record.updatedBy === undefined ? {} : { updated_by_principal_id: record.updatedBy }),
  }
}

/**
 * A replayed receipt is filtered again for the current caller: the stored copy was written for the credential used
 * then.
 */
function withoutDeploymentState(body: DeveloperMemorySettings, auth: AuthContext): DeveloperMemorySettings {
  if (seesDeploymentState(auth) || body.d4_available === undefined) return body
  const { d4_available: _hidden, ...rest } = body
  return rest
}

/** The caller has already checked that the Space is visible. */
export async function readDeveloperMemorySettings(engine: Engine, scope: MemorySettingsScope, auth: AuthContext): Promise<DeveloperMemorySettings> {
  return developerMemorySettings(engine, await readMemorySettings(engine.db, scope), auth)
}

export async function updateMemorySettingsCommand(
  engine: Engine,
  auth: AuthContext,
  command: {
    readonly spaceId: string
    readonly input: z.infer<typeof UpdateMemorySettingsRequestSchema>
    readonly idempotencyKey: string | undefined
  },
): Promise<DeveloperMemorySettings> {
  const scoped = scopeEngine(engine, auth)
  const scope = { tenantId: auth.tenant_id, spaceId: command.spaceId }
  return spaceWriteTransaction(scoped, async (tx): Promise<DeveloperMemorySettings> => {
    await guardTenantLifecycleWrite(tx, auth.tenant_id)
    assertDelegatedSpaces(auth, [command.spaceId])
    await lockOwnedSpace(tx, auth, command.spaceId)
    const decision = await beginOptionalIdempotentCommand(tx, {
      auth, key: command.idempotencyKey, operation: "v2:memory-settings:update",
      // Include only the fields that were given.
      input: {
        space_id: command.spaceId,
        ...(command.input.memory_dreaming === undefined ? {} : { memory_dreaming: command.input.memory_dreaming }),
        ...(command.input.dormancy === undefined ? {} : { dormancy: command.input.dormancy }),
        ...(command.input.d4 === undefined ? {} : { d4: command.input.d4 }),
      },
      responseSchema: DeveloperMemorySettingsSchema,
    })
    if (decision?.kind === "replay") return withoutDeploymentState(decision.body, auth)
    const record = await writeMemorySettings(tx, scope, {
      mode: command.input.memory_dreaming, dormancy: command.input.dormancy, d4: command.input.d4, principalId: auth.principal_id,
    })
    await recordGovernanceEvent(tx, scoped, auth, {
      action: "memory.settings.update", resourceKind: "space", resourceId: command.spaceId, spaceId: command.spaceId,
    })
    const body = developerMemorySettings(engine, record, auth)
    await completeOptionalIdempotentCommand({ tx, decision, status: 200, body })
    return body
  })
}
