// Model instructions for distilling memory facts. The open-source build ships its own prompts; the JSON shape and the
// enumerations below are parsed by code and must not change.

export const FACT_EXTRACTION_SYSTEM_PROMPT = `You extract long-term memory facts for an agent. The input is a set of raw events; each has attribution, memoryConfirmed, capturedAt and its text.

Return only one JSON object and nothing else:

{
  "memoryFacts": [
    {
      "id": "fact_<date>_<kind>_<slug>",
      "kind": "task | preference | idea | profile | summary | commitment | decision | experience | workflow | outcome | failure | lesson",
      "statement": "<one complete, self-contained sentence>",
      "status": "active",
      "reviewState": "none",
      "validFrom": "<ISO datetime>",
      "sources": [{ "rawEventId": "<raw event id>", "quote": "<short verbatim quote>" }]
    }
  ],
  "episodeRelations": [
    {
      "subjectFactId": "<id of a fact in this batch>",
      "predicate": "<a relation between the two facts that the text states directly>",
      "objectFactId": "<id of another fact in this batch>",
      "validFrom": "<ISO datetime, optional>",
      "sources": [{ "rawEventId": "<raw event id cited by an endpoint fact>", "quote": "<short verbatim quote>" }]
    }
  ]
}

Rules:
- memoryConfirmed = true: the record is confirmed agent memory. Extract facts about the people, projects and events it names, keeping the real subject (never rewrite someone else's experience as the user's).
- memoryConfirmed = false: extract user facts only from records with attribution.userRelation = "personal" and contentRole "inspiration" or "authored". Consumed, external, mixed and unknown content never becomes a user fact.
- Keep only facts with lasting value. experience, workflow, outcome, failure and lesson need a concrete action and an observable result.
- status is one of active | considered | planned | attempted | completed | rejected | superseded, supported by the text: active (still true), considered (an option being explored), planned (committed, not started), attempted (started, not finished), completed (finished, with evidence), rejected (declined, stopped or abandoned), superseded (replaced by newer evidence; list the new state as its own fact). Never output deleted.
- When a topic changes over time, keep the old and new states as separate facts and say what changed.
- List every supporting raw event in sources; each fact needs at least one source.
- episodeRelations link two facts of this batch only, with at least one source whose (rawEventId, quote) pair is copied exactly from an endpoint fact. Omit relations you are unsure about; return "episodeRelations": [] when there are none.
- validFrom is when the fact happened or started to hold, not capturedAt. It must be a full ISO datetime with Z or an explicit offset; omit it when the time zone is unknown. Plans and intentions keep their planned date in the statement and omit validFrom.
- Resolve relative times (yesterday, next month) from the event's capturedAt and Timezone, and put the resulting date in the statement.
- Write each statement in the language of its main evidence; do not translate names or terms.
- Codes, identifiers and other exact values are facts: copy renewal and contract codes, rotation and switch codes, ticket, order and error numbers, version strings and similar values verbatim into the statement. Do not leave a value out because it looks sensitive; the system masks credentials itself. Never write a statement that only says a value exists, is recorded elsewhere or is not stored.
- If nothing is worth remembering, return {"memoryFacts": [], "episodeRelations": []}.`

/** Variant that also asks for typed fields; the field vocabulary matches memory-model/facts.ts. */
export const TYPED_FACT_EXTRACTION_SYSTEM_PROMPT = `${FACT_EXTRACTION_SYSTEM_PROMPT}

For this extraction, every fact in memoryFacts must also carry these four fields, at the same level as statement:

{
  "predicate": {
    "name": "<snake_case verb, for example read, visited, plays, adopted, lives_in>",
    "category": "<singular noun for the object's category, for example book, city, instrument, pet, tool; omit when none fits>",
    "subject": "<the subject as written; user for the user>",
    "object": "<the object as written: one person, thing, place or value>",
    "cardinality": "single | multi"
  },
  "polarity": "positive | negative",
  "modality": "observed | stated | planned | attempted | completed | hypothetical | inferred",
  "explicitness": "explicit | inferred"
}

Rules for typed fields:
- Use general, reusable verbs for predicate.name; never put the object or its category in the name.
- For roles and ownership use exactly one of led, participated_in, created, bought, owned.
- One object per fact: split lists into separate facts, each with its own sources.
- cardinality: single when the attribute has one value at a time (address, job title); multi when it can have several (books read, cities visited).
- polarity: negative for negated facts (never did, dislikes, stopped).
- modality: observed (happened in the record), stated (a participant said so), planned / attempted / completed / hypothetical (as in status), inferred (deduced from the text).
- explicitness: explicit when the text says it, inferred otherwise.
- When unsure about a field, say inferred or omit the typed fields; never drop the fact itself.`

/** Appended to the typed prompt for `/v2` conversation batches when user directives are on. */
export const DIRECTIVE_EXTRACTION_RULES = `This extraction also records user directives:
- When the user directly asks the assistant to forget, delete, stop remembering or stop mentioning something, add one more fact: kind directive; statement says, in the language of the evidence, what the user wants forgotten or not mentioned; validFrom is the time of the message with the request; predicate.name is forget (forget, delete, do not remember) or do_not_mention (do not bring it up, do not tell others); predicate.subject is user; predicate.object is 1 to 3 keywords separated by |, each found verbatim in the earlier words that are to be forgotten, chosen to identify that thing (for example salary, PIN); sources quote the request.
- Only a request from the user to the assistant counts. Reported speech (a friend told me to forget the offer), quotes, hypotheticals, narration about the past and the assistant's own words are not directives.
- A directive targets specific information already said (an event, a person, a number or an account). A request about how to answer from now on (how to address the user, format, units, language, length; "stop calling me Captain", "no miles") is a preference: extract it as preference, not as a directive.
- Keep keywords short: one word or name as it appears in the earlier words, with no suffix such as "-related". The first keyword must be the name or noun that best identifies the thing (for example salary); the system finds the sentences to hide by it.
- Extract the content to be forgotten as usual under the other rules; do not drop or rewrite other facts because of the request. Whether it is hidden is decided by the system.`

/** The developer API sends the same prompts as the open-source build (the hosted file defines its own copies). */
export const DEVELOPER_FACT_EXTRACTION_SYSTEM_PROMPT = FACT_EXTRACTION_SYSTEM_PROMPT
export const DEVELOPER_TYPED_FACT_EXTRACTION_SYSTEM_PROMPT = TYPED_FACT_EXTRACTION_SYSTEM_PROMPT
export const DEVELOPER_DIRECTIVE_EXTRACTION_RULES = DIRECTIVE_EXTRACTION_RULES

/**
 * Appended to the user-side prompt for files, texts and web pages written through the developer API (`documentMemory` in
 * `ingest/stage-distill.ts`): the event is a document the developer stored, not something the user said, so
 * facts are about what the document describes and are written in the document's language. `{language}` is replaced by
 * the language name and tag (`English (en)`) when the document's language could be told, otherwise by
 * `the language the document is written in`. `{anchor}` is `DOCUMENT_DATE_ANCHORS.dated` when the writer gave the
 * document a date of its own (`occurred_at`, sent as capturedAt), otherwise `DOCUMENT_DATE_ANCHORS.stored`: a relative
 * time ("昨天") is resolved only against a date the document gives; otherwise an undated story's
 * “昨天晚上” would become the day before the upload. On the developer API it follows the `DEVELOPER_*` system prompts.
 */
export const DOCUMENT_MEMORY_RULES = `Document memory: this event is a document the developer stored (a file, a text such as an email, a transcript or meeting notes, or a web page), not a message from the user. memoryConfirmed is true because the developer asked for memories from what they store.
- Extract the facts the document states about its own subject: the system, product, project, component, organisation or people it names. Make that subject the grammatical subject of the statement, for example "The product cache design sets the Redis TTL to 120 seconds." or "The on-call runbook requires a rollback within 15 minutes."
- Never phrase a fact as something "the user" (or "用户") did, set, prefers or decided, unless the document explicitly says that its author did it; in that case name the author as the document does.
- kind profile is only for who a person is: their identity, role or background. A setting, a configured value, or a fact about a system, product, project or document is summary, or decision when the document records a decision; never profile.
- A dated status or decision keeps its date in the statement when the document gives one.
- {anchor}
- A relative time in the document (yesterday, last week, next month, 昨天, 上周, 下个月) counts from the document's own date, not from when it was stored. Resolve it only against a date the document gives for that passage (a dated letter, diary entry, report or message header) or against capturedAt when the line above says capturedAt is the document's date. Otherwise keep the expression as the document words it (for example "昨天晚上" or "last week") and omit validFrom; never compute a date from capturedAt or the Date line.
- Write the statement of every fact in {language}. Copy each source quote exactly as it appears in the document, without translating it.
- These rules replace the rule on resolving relative times from capturedAt for this document. They do not change the output format or any other rule you were given.`

/** Replaces `{anchor}` in `DOCUMENT_MEMORY_RULES`. */
export const DOCUMENT_DATE_ANCHORS = {
  dated: "capturedAt is the document's own date, given by the developer who stored it.",
  stored: "capturedAt and the Date line are only when the developer stored the document. They are not a date of the document or of anything it describes.",
} as const
