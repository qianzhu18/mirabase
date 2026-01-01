/**
 * The `/llms.txt` section of the knowledge layer, appended only with `MIRABASE_KNOWLEDGE_MAP` on; off, `/llms.txt` is
 * byte-identical to the baseline.
 */
export const LLMS_TXT_KNOWLEDGE = `
## Knowledge

This deployment organizes what your documents say into knowledge items, computed on read from what is already stored:
nothing is generated and no model is called. Four reads share one set of ids, one permission rule and one \`map_id\`:

- \`GET /v2/spaces/{space_id}/knowledge\`: the map. Sources (files, and independent sources: byte-identical copies, copies
  and replaced versions count once), document facts, tables with their columns, what needs attention (failed,
  duplicate, superseded, not extracted) and \`coverage\`, how many documents facts were extracted from so far. Counts
  cover only what you can read. \`budget_tokens\` (default 800, at most 4,000); \`ETag\` and 304. Where the deployment
  groups sources into topics, \`topics\` lists them; a topic name is system-generated unless \`label_source\` is
  \`owner\`, and is never a fact.
- \`GET /v2/spaces/{space_id}/knowledge/items\`: \`type\` \`fact\` (default), \`table\` or \`attention[:kind]\`. A fact is one
  statement, merged across files, with \`sources.files\` and \`sources.independent\`, a quote and \`dates\`:
  \`stated_date\` only when the quote names that day, \`written_at\` when the source was written, \`occurred_at\` as you
  set it. \`q\` matches words; \`query\` searches by meaning through the search pipeline (it counts as a search) and also
  returns tables and passages. \`limit\` (default 5, at most 50), \`cursor\`, \`budget_tokens\`.
- \`GET /v2/knowledge/items/{item_id}\`: one item. \`view=evidence\` gives every quote with its file, version,
  \`char_start\`/\`char_end\` (code points, usable as \`offset\` of \`view=text\`) and \`window\` characters around it,
  masked by forget requests like search results; an \`evidence_id\` stays the same while the quote stays in the file.
  A table item lists its column types.
- \`POST /v2/spaces/{space_id}/knowledge/tables/{entry_id}/aggregate\`: \`{op, column?, filter?, date?, group_by?, sheet?}\`
  computed exactly over the whole table; the answer names the rows matched and the conditions used. A table that cannot
  be computed answers 422 \`table_not_computable\` with the reason in the message.
- \`GET /v2/spaces/{space_id}/knowledge/entities\`: the entities your facts name (people, places, products), most-named
  first, with how many facts you can read name each; \`cursor\`, \`limit\`. \`GET /v2/knowledge/entities/{entity_id}\`:
  one entity with those facts, each with its quote and source; \`space_id\` keeps one Space. An entity none of whose facts
  you can read is 404. Only conversations register entities so far; documents add none.

\`/.mirabase/knowledge/INDEX.md\` is the map as Markdown (at most 800 tokens, read-only, no facts). \`GET /v2/memories\`
carries \`origin\`: \`document\`, \`conversation\` or \`direct\`. \`GET /v2/entries/{entry_id}/dossier\` (or
\`GET /v2/spaces/{space_id}/files/dossier?path=\`) shows one source: who stored each version, its metadata, how it was
processed, its dates, related sources with the rule that relates them, and how it was used. MCP: the \`knowledge\`
toolset (\`mira.knowledge.map\`, \`.search\`, \`.get\`, \`.aggregate\`). A key with a \`metadata_scope\` can use the four
reads but not \`INDEX.md\` or the dossier.

\`POST /v2/retrieval/context\` can return a fact in place of the passage it was extracted from. The item has
\`selected_by: "knowledge"\`; its \`text\` is the fact's quote in that version (cited like any passage), and its \`memory\`
is the fact, with \`memory.sources\` counting the files you can read that state it and how many independent sources they
represent. The compact text includes it as \`Fact: …\` under the quote, unless that line would merely repeat the quote.

## Available with the knowledge layer

- GET /v2/spaces/{space_id}/knowledge
- GET /v2/spaces/{space_id}/knowledge/items
- GET /v2/knowledge/items/{item_id}
- POST /v2/spaces/{space_id}/knowledge/tables/{entry_id}/aggregate
- GET /v2/spaces/{space_id}/knowledge/entities
- GET /v2/knowledge/entities/{entity_id}
- GET /v2/entries/{entry_id}/dossier
- GET /v2/spaces/{space_id}/files/dossier
`
