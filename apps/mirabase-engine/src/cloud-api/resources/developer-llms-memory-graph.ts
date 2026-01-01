/**
 * `/llms.txt` sections of the two read-only memory views, appended after the guide only when their switch is on, so a
 * deployment with both off returns the baseline bytes. `management-routes.test.ts` reconciles each list with the live
 * operations tagged with the feature.
 */
export const LLMS_TXT_LINKING = `
## Relations between memories

This deployment exposes how memories relate. \`GET /v2/memories/{memory_id}/related\` lists the memories linked to one
memory; \`POST /v2/spaces/{space_id}/memory/graph\` walks the links from the memories you name (\`start.memory_ids\`, or
\`start.entity\` for the memories that mention a name) and returns the subgraph as \`nodes\` and \`edges\`. Relations:
\`updates\` (the memory replaced the related one: a newer value of the same attribute, or a supersede a person approved),
\`merged_from\` (the related memory was folded into this one by an approved merge), \`supports\` (both rest on the same
quote of the same source). \`extends\`, \`derives\` and \`contradicts\` are in the vocabulary and not written yet. \`origin\`
says where a relation comes from: \`rule\` or \`dream\`. \`depth\` is 1 to 3.

No model is called and nothing is stored for these reads. A relation holds only while both memories are ones you can
read now: edit, trash, purge or forget a source and the relation is gone from the next answer; restore the source or
undo the request to forget and it is back. Every hop is checked like \`GET /v2/memories/{memory_id}\`: a memory you
cannot read is never returned, counted or walked through, and relations never cross Spaces or scopes. \`include=evidence\`
adds, for each relation, the Entry and version both ends rest on; \`GET /v2/memories/{memory_id}/provenance\` has the
quotes. To start from a question, call \`POST /v2/retrieval/search\` with \`output: "memories"\` and pass the ids. A key
with a \`metadata_scope\` cannot call these (403 \`scoped_key_route_unavailable\`). The MCP tool \`mira.memory.related\`
returns one line per related memory.

## Available with memory linking

- GET /v2/memories/{memory_id}/related
- POST /v2/spaces/{space_id}/memory/graph
`

export const LLMS_TXT_PROFILE = `
## Profile

This deployment serves a profile for each Space: \`GET /v2/spaces/{space_id}/profile\` returns the standing memories
about the person the Space is for, in sections \`identity\`, \`preferences\`, \`goals\`, \`ways_of_working\` and
\`relationships\`. Nothing is generated and no model is called: every line is one memory you can read, with its \`id\`,
so \`POST /v2/memories/{memory_id}/correct\`, \`DELETE /v2/memories/{memory_id}\` and \`POST /v2/memories/{memory_id}/review\`
change the profile, and \`GET /v2/memories/{memory_id}/provenance\` shows where a line came from. Edit, trash, purge or
forget a source and the next read differs, with a new \`etag\` (\`If-None-Match\` gives 304 while nothing changed). Only
what holds now is listed: a replaced value appears under \`replaces\` of the value that replaced it, and dormant memories
are left out. Statements that read as sensitive (where the person lives, family, health) are listed here, unlike in
\`MEMORY.md\`. \`basis\` is \`stated\` (distilled from the source's words) or \`written\`
(written directly). \`max_tokens\` (default 600, at most 2,000) bounds the Markdown form; \`sections\` keeps some sections;
\`scope=agent\` reads Agents' private memories (an Agent its own, the Space owner every Agent's); \`include=candidates\` adds unreviewed lines.

With \`Accept: text/markdown\` the response is Markdown, one memory per line ending in \`[p1]\` and a \`References\` table
of memory ids; \`/.mirabase/memory/PROFILE.md\` is the same text for the project scope at the default budget, read-only.
Keep one end user per Space: a Space holding several people's conversations mixes them in one profile. A key with a
\`metadata_scope\` cannot read profiles (403 \`scoped_key_route_unavailable\`). The MCP tool \`mira.profile.get\` returns
the Markdown.

## Available with memory profiles

- GET /v2/spaces/{space_id}/profile
`
