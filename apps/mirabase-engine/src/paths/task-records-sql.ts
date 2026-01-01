import { SYSTEM_ROOT_KEY, TASK_FILE_PATTERN, TASK_MONTH_PATTERN, TASKS_KEY } from "./normalize.js"

/**
 * Task records of the experience layer in SQL: the SQL half of `isTaskRecord` (`paths/normalize.ts`), the one rule every
 * derived view uses. An entry is a record when it is excluded from distillation and one of its file
 * nodes has the record's layout: `.mirabase/tasks/<yyyy-mm>/task_<24 hex>.md`, the file directly in the month
 * directory, at the root of the Space or below any directory (a member with a write root has its records under it). The
 * patterns are the strings the JavaScript rule compiles, so the two cannot drift apart. They are system files: derived
 * views of a Space's documents (the knowledge map, its items and tables, topics) never count or name them, and the
 * context pack leaves them out by the same rule (`paths/resolve.ts`).
 *
 * The comparison is on `name_key`, so case and full-width spellings cannot get around the rule. Each ancestor is read by
 * primary key in a scalar subquery (`NODE_PATH_SQL` explains why not a join over `unnest(ancestor_ids)`); the cheap test
 * (`memory_exclude`, the file name) comes first. The aliases must be constants from the call site.
 */

/** Whether the path node `node` (a row of `path_nodes`) has the layout of a task record. */
export function nodeHasTaskRecordLayoutSql(node: string): string {
  const nameAt = (back: number): string =>
    `(SELECT step.name_key FROM path_nodes AS step
       WHERE step.tenant = ${node}.tenant AND step.id = ${node}.ancestor_ids[cardinality(${node}.ancestor_ids) - ${String(back)}])`
  return `(${node}.name_key ~ '${TASK_FILE_PATTERN}' AND cardinality(${node}.ancestor_ids) >= 3
    AND ${nameAt(0)} ~ '${TASK_MONTH_PATTERN}' AND ${nameAt(1)} = '${TASKS_KEY}' AND ${nameAt(2)} = '${SYSTEM_ROOT_KEY}')`
}

/** Whether the entry `entry` (a row of `entries`) is a task record (`isTaskRecord`). */
export function entryIsTaskRecordSql(entry: string): string {
  return `(${entry}.memory_exclude = TRUE AND EXISTS (SELECT 1 FROM path_nodes AS task_node
                   WHERE task_node.tenant = ${entry}.tenant AND task_node.entry_id = ${entry}.id AND ${nodeHasTaskRecordLayoutSql("task_node")}))`
}
