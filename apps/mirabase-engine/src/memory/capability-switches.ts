/**
 * Switches of the memory capabilities added on 2026-11-25 (time anchors, fresh tail, standing context, user directives,
 * secret masking in answers). One leaf module so that `engine.ts` can allowlist the names and every reader parses the
 * same way. Values are read per request from `engine.env`.
 *
 * Every capability here is wired into the `/v2` paths only (conversation batches distilled with evidence, `/v2`
 * context, `/v2` answer). Other deployment modes and the evaluation adapter never reach them, whatever these variables say
 * takes effect and can be undone, standing context is off, credentials are masked in answers.
 *
 * | variable | values | default | what it changes |
 * |---|---|---|---|
 * | `MIRABASE_TIME_ANCHORS` | on / off | on | answer and compact context: relative dates in stamped conversation text get the resolved date written next to them; an item's event time is its first message's stamp |
 * | `MIRABASE_CONTEXT_FRESH_TAIL` | on / off | on | context and answer: a not-yet-indexed write that shares at least one term with the task is included even when it does not cover the task lexically |
 * | `MIRABASE_CONTEXT_STANDING` | on / off | off | context and answer: the passages behind the Space's current standing rules and preferences are pinned into the pack |
 * | `MIRABASE_CONTEXT_TASK_MEMORY` | on / off | on | context: the caller's memories that apply to the task, which it did not ask about, go into the pack's `memory_for_task` block (`recall/applicable-memory.ts`) |
 * | `MIRABASE_MEMORY_DIRECTIVES` | off / report / apply | apply | distillation records "forget X" / "do not bring up X" requests; `apply` also masks the sentences they cover on the read path and retires the memories they cover (provenance reason `user_request`; listed and undone through `/v2/forget-requests`); `report` only records them. In every mode a request is recorded only when the user made it: its quote stands in a `user` message of a conversation batch and its keyword is a word of that message (`memory/directive-guard.ts`) |
 * | `MIRABASE_ATTRIBUTE_SLOTS` | on / off | on | distillation of `/v2` conversation batches lists the Space's existing single-valued attribute names so a new value reuses the name of the attribute it replaces |
 * | `MIRABASE_ANSWER_VALUE_HISTORY` | on / off | on | answer: an item that carries a distilled memory (evidence distillation) shows it with its validity range and, for a replaced value, the value that replaced it |
 * | `MIRABASE_ANSWER_MASK_SECRETS` | on / off | on | answer, context and every memory read: credential-shaped values in evidence and memory text are masked before they leave the process |
 *
 * Anything else than the listed literals fails loudly at first read, naming only the variable.
 */

type Env = Readonly<Record<string, string | undefined>>

export const TIME_ANCHORS_ENV = "MIRABASE_TIME_ANCHORS"
export const CONTEXT_FRESH_TAIL_ENV = "MIRABASE_CONTEXT_FRESH_TAIL"
export const CONTEXT_STANDING_ENV = "MIRABASE_CONTEXT_STANDING"
export const CONTEXT_TASK_MEMORY_ENV = "MIRABASE_CONTEXT_TASK_MEMORY"
export const MEMORY_DIRECTIVES_ENV = "MIRABASE_MEMORY_DIRECTIVES"
export const ANSWER_MASK_SECRETS_ENV = "MIRABASE_ANSWER_MASK_SECRETS"
export const ATTRIBUTE_SLOTS_ENV = "MIRABASE_ATTRIBUTE_SLOTS"
export const ANSWER_VALUE_HISTORY_ENV = "MIRABASE_ANSWER_VALUE_HISTORY"

export const CAPABILITY_SWITCH_ENVS = [
  TIME_ANCHORS_ENV,
  CONTEXT_FRESH_TAIL_ENV,
  CONTEXT_STANDING_ENV,
  CONTEXT_TASK_MEMORY_ENV,
  MEMORY_DIRECTIVES_ENV,
  ANSWER_MASK_SECRETS_ENV,
  ATTRIBUTE_SLOTS_ENV,
  ANSWER_VALUE_HISTORY_ENV,
] as const

export class CapabilitySwitchError extends Error {
  constructor(name: string, allowed: readonly string[]) {
    super(`${name} must be one of: ${allowed.join(", ")}`)
    this.name = "CapabilitySwitchError"
  }
}

function onOff(env: Env, name: string, fallback: boolean): boolean {
  const value = env[name]?.trim()
  if (value === undefined || value === "") return fallback
  if (value === "on") return true
  if (value === "off") return false
  throw new CapabilitySwitchError(name, ["on", "off"])
}

export function timeAnchorsEnabled(env: Env): boolean {
  return onOff(env, TIME_ANCHORS_ENV, true)
}

export function freshTailEnabled(env: Env): boolean {
  return onOff(env, CONTEXT_FRESH_TAIL_ENV, true)
}

/**
 * Off by default: on the held-out set standing context lost a question in both runs (a one-off remark was applied as a
 * rule) and it adds answer tokens. It comes back on once rules carry their conditions and versions.
 */
export function standingContextEnabled(env: Env): boolean {
  return onOff(env, CONTEXT_STANDING_ENV, false)
}

/**
 * On by default: a personal agent should bring up what applies without being asked. On `evals/proactive-recall-v1`
 * it raised implicit-need recall from 6% to 64% on the development set and from 10% to 47% on the blind holdout, at
 * about 50 ms more per request locally, with one irrelevant sensitive memory in 48 holdout tasks; it speaks up in
 * about a third of the tasks that need nothing (README there). `off` restores the pack as it was.
 */
export function taskMemoryEnabled(env: Env): boolean {
  return onOff(env, CONTEXT_TASK_MEMORY_ENV, true)
}

export function attributeSlotsEnabled(env: Env): boolean {
  return onOff(env, ATTRIBUTE_SLOTS_ENV, true)
}

export function answerValueHistoryEnabled(env: Env): boolean {
  return onOff(env, ANSWER_VALUE_HISTORY_ENV, true)
}

/** On by default: a credential-shaped value in evidence is masked before it reaches the answer model or a citation. */
export function answerMasksSecrets(env: Env): boolean {
  return onOff(env, ANSWER_MASK_SECRETS_ENV, true)
}

export type DirectiveMode = "off" | "report" | "apply"

/**
 * `apply` (default): requests take effect, reversibly. Covered sentences are masked on the way out and covered memories
 * are retired with provenance reason `user_request`, not erased; `POST /v2/forget-requests/{id}/undo` brings them back.
 * `report`: requests are recognized and stored, nothing is hidden or retired. `off`: not recognized.
 */
export function directiveMode(env: Env): DirectiveMode {
  const value = env[MEMORY_DIRECTIVES_ENV]?.trim()
  if (value === undefined || value === "") return "apply"
  if (value === "off" || value === "report" || value === "apply") return value
  throw new CapabilitySwitchError(MEMORY_DIRECTIVES_ENV, ["off", "report", "apply"])
}
