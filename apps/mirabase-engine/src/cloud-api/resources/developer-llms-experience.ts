/**
 * `/llms.txt` section of the experience layer (phase 0, task records), appended only with `MIRABASE_EXPERIENCE=on`, so a
 * deployment with the switch off returns the baseline bytes. `management-routes.test.ts` reconciles the list with the
 * live operations tagged `experience`.
 */
export const LLMS_TXT_EXPERIENCE = `
## Task records

This deployment keeps task records: how an agent got a piece of work done, as a versioned Markdown file in the Space.
\`POST /v2/spaces/{space_id}/tasks\` takes a structured trace (\`trace.prompt\`, \`started_at\`, \`ended_at\`, the ordered
\`tool_calls\` with \`tool\`, \`kind\` (\`read\`, \`edit\`, \`run\`, \`search\`, \`other\`), \`ok\`, and a \`command\` for runs or a
path relative to the project for the rest, and \`verify\` with the test command and its exit code) and writes
\`/.mirabase/tasks/<yyyy-mm>/<task_id>.md\`. Send only these fields: anything else is 422, and paths must be relative.
Never send file contents or tool output. Secrets in the prompt and commands are redacted before anything is stored.

The steps are derived without a model and the same trace always gives the same steps: failed calls, edits a later
\`git checkout --\`, \`git restore\` or \`rm\` reverted, and earlier runs of a command that ran again are removed as dead ends;
reads after the verify run are dropped. Each step has preconditions (files that must exist, files written before it)
and postconditions (files written, the exit code). Touched files are matched to the Space file under \`project_root\`
(default \`/\`) and recorded with their \`entry_id\` and \`version_id\` when you can read them. With \`verify\` the outcome
is \`succeeded\` (exit 0) or \`failed\`, verified by \`test\`; without it, \`trace.outcome\` or \`unknown\`. Use
\`Idempotency-Key\`: a retry with the same key returns the same record. The file is an ordinary file: read, list, diff,
trash and purge it with the file endpoints; it is not distilled into memories. The write needs \`knowledge:write\` and
the same rights as writing a file at that path.

A member with a \`write_root\` (or only a \`read_root\`) in the Space gets the record inside that directory, at
\`<root>/.mirabase/tasks/<yyyy-mm>/<task_id>.md\`; read \`path\` from the response. Who can read a record follows from
its path. Task records (files at \`.mirabase/tasks/<yyyy-mm>/task_<id>.md\` whose front matter starts with
\`mirabase: task/1\`) are not used as knowledge by \`POST /v2/retrieval/context\` and are not distilled into memories
unless written with \`memory_exclude=false\`; search still finds them. Other files in those directories are ordinary
files. The record's \`author\` is the caller; a file written at a record's path that names another author is 403
\`forbidden\` unless written by the Space's owner or a tenant admin. A key with a \`metadata_scope\` gets 403
\`scoped_key_route_unavailable\`. A record is at most 262,144 bytes (413 \`payload_too_large\`: send fewer or shorter
tool calls; the attempt still counts). A key writes at most 200 records an hour and an account at most 1,000; beyond
that, 429 \`rate_limited\` with \`limit: "task_records"\` and \`Retry-After\`.

## Available with task records

- POST /v2/spaces/{space_id}/tasks
`
