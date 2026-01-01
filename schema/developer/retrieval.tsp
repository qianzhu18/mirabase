import "@typespec/http";
import "@typespec/openapi";
import "./common.tsp";
import "./entries.tsp";

using TypeSpec.Http;
using TypeSpec.OpenAPI;

namespace MirabaseDev {
  union DevContextPurpose {
    "task",
    "coding",
    "research",
    "audit",
  }

  /**
   * `fast` uses no model and matches words only; `standard` adds semantic search and reranking; `deep` looks at twice
   * as many candidates.
   */
  union DevContextTier {
    "fast",
    "standard",
    "deep",
  }

  /**
   * Where a context item came from. `memory` here means memories that are relevant to the task: memories written
   * as Entries and distilled facts. It is not the whole memory: that is `memory_view`, a generated index of what is
   * confirmed, sent alongside the items. `knowledge` is everything else found by search, `files` the files the task
   * names, `changes` what was written recently, `skills` and `agent_profile` an Agent's own.
   */
  union DevContextSource {
    "memory",
    "agent_profile",
    "skills",
    "files",
    "changes",
    "knowledge",
  }

  /** Per-source preference from 0 to 1, normalized by the service together with the defaults of the sources you leave out. `0` turns a source off. */
  model DevContextWeights {
    /** Weight of `memory`: memories relevant to the task. */
    @minValue(0) @maxValue(1) memory?: float64;
    /** Weight of `agent_profile`: the Agent's own profile. */
    @minValue(0) @maxValue(1) agent_profile?: float64;
    /** Weight of `skills`: the Agent's own skills. */
    @minValue(0) @maxValue(1) skills?: float64;
    /** Weight of `files`: the files the task names. */
    @minValue(0) @maxValue(1) files?: float64;
    /** Weight of `changes`: what was written recently. */
    @minValue(0) @maxValue(1) changes?: float64;
    /** Weight of `knowledge`: everything else found by search. */
    @minValue(0) @maxValue(1) knowledge?: float64;
  }

  /** Matches an Entry holding any one of these values under the key. */
  model DevMetadataAnyOf {
    /** The values to match, 1 to 32 of them. */
    @minItems(1)
    @maxItems(32)
    any: DevMetadataValue[];
  }

  /**
   * Conditions an Entry must meet to be a candidate; they are ANDed, and at least one is required. They apply before
   * ranking, so `limit` and `budget_tokens` are spent on matching Entries only, and the freshness buffer and the final
   * authorization check use the same conditions.
   *
   * On `search` this narrows every hit. On `context` and `answer` it narrows every source that reads Entries
   * (knowledge, files, changes, skills, agent profile); `memory_view` is not filtered. An Entry without metadata, which
   * includes memory facets, never matches a `metadata` condition.
   */
  model DevRetrievalFilter {
    /**
     * Exact match on Entry metadata, 1 to 32 keys. A string matches Entries holding that value under
     * the key; `{any: [...]}` matches Entries holding at least one of them. Keys are ANDed.
     */
    metadata?: Record<DevMetadataValue | DevMetadataAnyOf>;

    /**
     * Keep Entries of these kinds: the values a hit reports as `source_type`. `file` is a file, `note` is ingested
     * text, `web` an ingested URL, `agent-conversation` an ingested conversation. The ingest `kind` names `text`,
     * `url`, and `conversation` are accepted as aliases of the last three.
     */
    @minItems(1)
    @maxItems(8)
    source_types?: DevSourceType[];

    /**
     * Keep Entries that happened at or after this instant. An Entry's time is its `occurred_at`, or
     * when it was written if it has none.
     */
    occurred_from?: utcDateTime;

    /** Keep Entries that happened at or before this instant. A value earlier than `occurred_from` returns 422. */
    occurred_to?: utcDateTime;

    /**
     * A condition on Entry metadata with `in`, `not`, `exists`, numeric and date ranges, combined with `and` and `or`.
     * It is ANDed with the other conditions, including `metadata`. Not taken by the MCP tools.
     */
    where?: DevFilterCondition;
  }

  /** A range bound: a number, or a date as `YYYY-MM-DD` or an ISO 8601 instant with an offset. All bounds of a condition have the same kind. */
  union DevFilterRangeBound {
    float64,
    string,
  }

  /**
   * One condition of `filter.where`. It is exactly one of four shapes, and anything else is 422:
   *
   * - `{"and": [...]}` or `{"or": [...]}`: 1 to 16 conditions;
   * - `{"not": condition}`;
   * - `{"key": "<metadata key>", <operator>}` with exactly one operator: `eq` (one value), `in` (1 to 32 values), `exists`
   *   (`true`: the Entry has the key; `false`: it does not), or a range of `gt`/`gte` and `lt`/`lte`.
   *
   * A range compares the values stored under the key. Numbers are decimals such as `-12` or `3.5`; dates are `YYYY-MM-DD`
   * or an ISO 8601 instant, and a value without an offset is read as UTC. A value that does not read as the bound's kind
   * is not compared. With several values under one key, the condition holds when any of them does.
   *
   * At most 3 levels of `and`, `or` and `not`, and at most 16 key conditions in all. `in` and `eq` also narrow the vector
   * search; `exists` and ranges are applied by the main database only, so a very selective range can return fewer
   * semantic matches than `limit`.
   */
  model DevFilterCondition {
    /** All of these hold. 1 to 16. */
    @minItems(1)
    @maxItems(16)
    `and`?: DevFilterCondition[];

    /** At least one of these holds. 1 to 16. */
    @minItems(1)
    @maxItems(16)
    `or`?: DevFilterCondition[];

    /** This does not hold. An Entry without the key satisfies `{"not": {"key": k, "eq": v}}`. */
    `not`?: DevFilterCondition;

    /** The metadata key of a key condition: 1 to 64 of a-z, 0-9, `_`, `.`, `-`. */
    @pattern("^[a-z0-9_.-]{1,64}$")
    key?: string;

    /** The Entry holds this value under the key. */
    @minLength(1)
    eq?: DevMetadataValue;

    /** The Entry holds one of these values under the key, 1 to 32 of them. */
    @minItems(1)
    @maxItems(32)
    `in`?: DevMetadataValue[];

    /** `true`: the Entry has the key; `false`: it does not. */
    exists?: boolean;

    /** Greater than. Not together with `gte`. */
    gt?: DevFilterRangeBound;

    /** Greater than or equal. Not together with `gt`. */
    gte?: DevFilterRangeBound;

    /** Less than. Not together with `lte`. */
    lt?: DevFilterRangeBound;

    /** Less than or equal. Not together with `lt`. */
    lte?: DevFilterRangeBound;
  }

  /**
   * How much retrieval work a request spends and what it keeps. The same fields on `search`, `context` and `answer`, all
   * optional: leave them out and retrieval is what it was.
   */
  model DevRetrievalKnobs {
    /**
     * A retrieval profile declared on this deployment: a named set of these settings (and of the candidate and rerank
     * widths). Fields sent in the request override the profile's. An unknown name is 422. When you send none, a profile
     * the deployment set as the default for the Spaces searched, or for your account, applies.
     */
    @pattern("^[a-z][a-z0-9_-]{0,63}$")
    profile?: string;

    /**
     * `false` skips the reranker: results keep the order of the fused candidates, scores are not relevance, and
     * `partial` is true when there are results. Cannot be combined with `min_score`; `true` cannot be combined with
     * tier `fast`.
     */
    rerank?: boolean;

    /**
     * The lowest rerank score kept, from 0 to 1. It replaces the service's default relevance floor and also removes
     * lexical matches below it. Hits from the freshness buffer (`freshness: pending_index`) have no rerank score and are
     * kept. Not applied when reranking failed (`partial` says so). Needs reranking.
     */
    @minValue(0)
    @maxValue(1)
    min_score?: float64;

    /**
     * At most this many passages from one Entry. A hard cap: the places it frees go to other Entries, not to more
     * passages of the same one. On `context` and `answer` it applies to search results, not to the files a task names
     * or to recent changes.
     */
    @minValue(1)
    @maxValue(50)
    max_per_entry?: int32;
  }

  /** The optional fields of a search hit that `fields` can keep. */
  union DevSearchHitField {
    "space_id",
    "path",
    "url",
    "occurred_at",
    "modified_at",
    "stated_date",
    "stated_date_from",
    "freshness",
    "memory",
  }

  @minLength(1)
  @maxLength(128)
  scalar DevSourceType extends string;

  /**
   * How relative time in a query is read. The same two fields on `search`, `context`, and `answer`. Time words are read
   * only on deployments with evidence-based memory enabled; elsewhere the fields are accepted and only `answer` uses
   * them.
   */
  model DevRetrievalClock {
    /**
     * The moment that relative time in the query ("yesterday", "last week") is counted from. Defaults to now. Send the
     * time of the message when you retrieve on behalf of an older one. On `answer` it is also the day the model is told
     * is today.
     */
    reference_time?: utcDateTime;

    /**
     * IANA time zone of the person asking, such as `America/New_York`: it decides which day "yesterday" is. Defaults to
     * the deployment's time zone. An unknown name returns 422.
     */
    timezone?: string;

    /**
     * Retrieve as of an earlier moment (RFC 3339 with an offset; within the last 90 days and not in the future, else
     * 422 `as_of_out_of_range`). Only passages of the version each Entry had at that moment come back, from Entries
     * that existed and were not in the trash then, and only memories held then, with what was known of them then.
     * Nothing written later is returned or shown to the answer model. The search index holds current versions only,
     * so an Entry that has changed since contributes nothing: the response's `as_of.not_searchable` names those
     * Entries, to read with `GET /v2/entries/{entry_id}/content?as_of=`. Text still being processed, recent changes
     * and the memory view are of the present and are not read. Permissions are those of now. Also the default
     * `reference_time`.
     */
    as_of?: utcDateTime;
  }

  /** What a retrieval response says about the moment it was read at. */
  model DevRetrievalAsOf {
    /** The moment, in UTC. */
    time: utcDateTime;

    /**
     * Entries you can read that existed at that moment and have changed since: their text of that moment is not in
     * the search index, so this result cannot contain it.
     */
    not_searchable: {
      /** How many, counted up to 100. */
      count: int32;

      /** True when there are more than `count`. */
      capped: boolean;

      /** Up to 20 of them, each with the version it had at that moment. */
      entries: {
        entry_id: DevId;
        version_id: DevId;
      }[];
    };
  }


  /** Which way a hit was found. Lexical and dense are the two main branches; the rest are sources with their own rule. */
  union DevExplainBranch {
    /** Word match over the indexed text. */
    "lexical",
    /** Semantic match on the passage. */
    "dense",
    /** Semantic match on the whole document. */
    "dense_document",
    /** Match on a fact distilled from the passage. */
    "memory",
    /** Match on a relation between facts. */
    "relation",
    /** Word match repeated inside the time window the query names. */
    "window_lexical",
    /** Semantic match repeated inside the time window the query names. */
    "window_dense",
    /** The newest Entries in scope, added for a question about the present. */
    "recent",
    /** Text written moments ago and not yet indexed. */
    "fresh_buffer",
    /** A file the task names by path or title. */
    "named_file",
    /** A recent change in the Spaces searched. */
    "recent_change",
    /** A skill file under `/.mirabase/skills/`. */
    "skill",
    /** The calling Agent's profile. */
    "agent_profile",
  }

  /** What let a hit past the relevance floor. */
  union DevExplainAdmission {
    /** Its rerank score was at or above the floor. */
    "score",
    /** It matched the query's words strongly enough to skip the floor. */
    "lexical_match",
    /** The query names its title. */
    "title_named",
    /** A source that nominates files without ranking them, such as a named file or a recent change. */
    "pinned",
    /** Another passage of the same Entry passed (answers only). */
    "same_entry",
    /** Nothing passed, so the best few were kept and marked as low confidence (answers only). */
    "low_confidence_fallback",
  }

  /** A rule that changed a hit's position. */
  union DevExplainBoost {
    /** It falls inside the time window the query names. */
    "time_window",
    /** It is the newest on its topic, for a question about the present. */
    "newest_on_topic",
    /** For a question about the present, passages about the same subject were ordered newest first, by date. */
    "newest_first",
  }

  model DevExplainBranchRank {
    branch: DevExplainBranch;

    /** 1-based position in that branch's own results, counting only results you can read. */
    rank: int32;
  }

  model DevExplainRank {
    /** 1-based position. */
    rank: int32;

    /** Comparable inside one response only. */
    score: float64;
  }

  model DevExplainRerank {
    ...DevExplainRank;

    /** Present when the score came from one clause of the task rather than the whole task: `clause_1`, `clause_2`, ... */
    pass?: string;
  }

  /** Why this hit came back. Only when the request set `explain`. */
  model DevHitExplain {
    /** The branches that returned it, with its position in each. Empty for a computed table. */
    found_by: DevExplainBranchRank[];

    /** Its position and score after the branches were merged, before reranking, both computed over the candidates you can read. */
    fused?: DevExplainRank;

    /** Its position and score from the reranker. Absent when reranking did not run or gave no score. */
    rerank?: DevExplainRerank;

    /** The query terms its text matched. Chinese is matched in two-character terms. */
    matched_terms?: string[];

    /** How well its words covered the query: `strong` skips the relevance floor, `covered` and `partial` do not. */
    lexical?: "strong" | "covered" | "partial";

    /** What let it past the relevance floor. Absent when no floor applied. */
    admitted_by?: DevExplainAdmission;

    /** Rules that moved it up. */
    boosts?: DevExplainBoost[];

    /** With `newest_first`: the date it was ordered by (`occurred_at`, else `stated_date`), `YYYY-MM-DD`. */
    reordered_by_date?: string;

    /** True on an item the service computed over a whole table (`table_aggregate:computed` in `route.rules_fired`). */
    computed_table?: true;
  }

  model DevExplainCandidateCount {
    branch: DevExplainBranch;

    /** How many candidates that branch returned that you can read. */
    count: int32;
  }

  model DevExplainRerankSummary {
    /** False when the reranker was skipped, failed or gave no scores; `score` is then not calibrated relevance. */
    applied: boolean;

    /** How many candidates were sent to the reranker. */
    pool: int32;

    /** How many reranked candidates fell below the relevance floor. */
    below_floor: int32;
  }

  /** How the retrieval ran, when the request set `explain`. */
  model DevExplainSummary {
    /** The terms the lexical branch searched for. */
    terms: string[];

    /** Candidates per branch, counting only those you can read. Branches that returned nothing you can read are left out. */
    candidates: DevExplainCandidateCount[];

    /** Candidates you can read after the branches were merged. */
    fused_count: int32;

    rerank: DevExplainRerankSummary;

    /** For a task that states several things: the clauses that were searched for separately. */
    clauses?: string[];

    /** `context` and `answer` at `standard` and `deep`, when the deployment plans: how the planning step went. */
    plan?: DevExplainPlan;
  }

  /** What kind of task the planner took the request for. */
  union DevTaskKind {
    "lookup",
    "howto",
    "coding",
    "debugging",
    "research",
    "audit",
    "current_state",
    "timeline",
    "aggregate",
    "personal",
  }

  model DevExplainPlanNeed {
    /** The search query for this need, derived from your task. */
    query: string;

    /** Sources the planner expects this need to come from. */
    sources: DevContextSource[];

    /** True for a need the task does not state but depends on, such as the auth configuration for a login bug. */
    implicit: boolean;
  }

  model DevExplainPlanCoverage {
    /** Planned needs with no supporting item in the first pack. */
    gaps: int32;

    /** Of those, needs a second, targeted search found evidence for. */
    filled: int32;

    /** Why the second search was not run, such as `deadline`. */
    skipped?: string;
  }

  /**
   * Before retrieving, the service asks a fast model which pieces of information the task needs, including ones it
   * does not name, and from which sources. The model sees only the task, never your content. When it does not answer
   * in time or answers badly, the service routes by its fixed rules, and `route.rules_fired` says why with
   * `planner:fallback:<reason>`.
   */
  model DevExplainPlan {
    /** `planned`, `cached` (the same task was planned moments ago), `fallback` (fixed rules were used), or `skipped`. */
    status: "planned" | "cached" | "fallback" | "skipped";

    /** For `fallback` and `skipped`: a stable code such as `timeout`, `error`, `quota`, `invalid_json`, or `rerank_off`. */
    reason?: string;

    /** Time spent waiting for the planner; 0 when cached. */
    latency_ms: int32;

    task_kind?: DevTaskKind;

    /** The planned needs, each searched and reranked on its own. */
    needs?: DevExplainPlanNeed[];

    /** True when the planner found a date window in the task. */
    time_window?: boolean;

    /** True when the planner read the task as a total, count, average or ranking. */
    aggregate?: boolean;

    /** True when the planner read the task as asking about the present state. */
    current?: boolean;

    /** Files named by the task or the plan that were looked up by name. */
    named_files?: int32;

    /** `deep` only: the check for planned needs with no supporting item. */
    coverage?: DevExplainPlanCoverage;
  }

  model DevAnswerSentence {
    /** One sentence of `answer`, with its `[cN]` marks. */
    text: string;

    /** The citations in that sentence, in order of first mention. */
    citation_ids: string[];
  }

  /** `explain` on an answer: the retrieval summary, plus which citations each sentence uses. */
  model DevAnswerExplain {
    ...DevExplainSummary;

    /** The answer split into sentences. Empty when the answer abstained. */
    sentences: DevAnswerSentence[];
  }

  /**
   * Retrieval options shared by `search`, `context` and `answer`.
   */
  model DevRetrievalExplainFlag {
    /**
     * True adds `explain` to every hit, item or citation and to the response: which branches found it, its position
     * before and after reranking, the query terms it matched, what let it past the relevance floor and which rules
     * moved it. Results and their order are the same with or without it. Costs nothing when left out. Counts, positions
     * and scores cover only candidates you can read: nothing outside your read root, metadata scope or permissions
     * is counted.
     */
    explain?: boolean;
  }

  @example(#{ task: "Draft the release notes for version 2.4", space_ids: #["default"], budget_tokens: 4000 })
  model DevContextRequest {
    /** What the context is for, in natural language. A task that states several things is searched for each of them. */
    @minLength(1)
    @maxLength(1000)
    task: string;

    /**
     * Space ids; `default` names your default Space, as it does in a path. Omit to use every Space you can read; a key
     * that can read more than 200 Spaces must name them (returns 422 otherwise).
     */
    @minItems(1)
    @maxItems(64)
    space_ids?: DevSpaceRef[];

    /** What the context is for (`task`, `coding`, `research`, or `audit`). Set this to skip intent inference. */
    purpose?: DevContextPurpose;

    /** Shift the budget between sources. Omit to use the shares that go with the purpose. */
    weights?: DevContextWeights;

    /**
     * `fast` uses no model and matches words only; `standard` adds semantic search and reranking; `deep` looks at
     * twice as many candidates and, with `detail: "graded"`, hands over twice as many full passages (6 instead of 3).
     */
    tier?: DevContextTier = "standard";

    /**
     * With `render: "compact"` (the default) it covers `rendered.text`, the text you put in the prompt, and defaults
     * to 2500. With `render: "text"` or `"json"` it covers the whole JSON response, not only `items`, and defaults
     * to 4000.
     */
    @minValue(500)
    @maxValue(16000)
    budget_tokens?: int32;

    /** Omits `memory_view` when it still matches `memory_view_etag`. */
    @minLength(1)
    @maxLength(128)
    have_memory_etag?: string;

    /**
     * Narrow what is searched before ranking. Applies to every source that reads Entries; `memory_view` is not filtered.
     */
    filter?: DevRetrievalFilter;

    /**
     * How the pack is laid out as text and what `budget_tokens` measures.
     *
     * `compact` (the default) adds `rendered` in the shortest layout: one line per source with its origin and one
     * time, and a repeated message timestamp inside a conversation passage written once. `budget_tokens` and
     * `tokens_used` count that text, which is what your model reads. A deployment can keep `json` as its default
     * during a notice period, and Mirabase Cloud does so now: without `render` it answers as `json` (no `rendered`).
     * `/llms.txt` says so on such a deployment. Send `render` when your code depends on the layout.
     *
     * `text` adds `rendered` in a longer layout, with both times of each source. `budget_tokens` and `tokens_used`
     * count the JSON response.
     *
     * `json` leaves `rendered` out; `budget_tokens` and `tokens_used` count the JSON response. Use it when you build
     * the prompt from `items` yourself. Before 2026-11-25 this was what a request without `render` got.
     *
     * `items` carries every id, time and locator in all three.
     */
    render?: "text" | "compact" | "json" = "compact";

    /**
     * How much text each item carries. `graded` (the default with `render: "compact"`): the first items of the pack
     * (3 on `standard`, 4 on `fast`, 6 on `deep`, 3 more when the task asks how something changed over time) carry
     * their passage; the rest are pointers (`detail: "pointer"` on the item): one sentence, plus `path` (or `url`, or
     * `entry_id`) and `version_id`, so you read the whole text with the file or entry read operations when you need it.
     * At most 6 pointers; recent changes are pointers outside an `audit`. `full` (the default with `text` and `json`):
     * every item carries its passage. `card` (never a default): as `graded`, but an item below the cutoff whose Entry
     * has a summary is a card (`detail: "card"` on the item: the Entry's summary and its outline's top headings, the
     * short form of `GET /v2/entries/{entry_id}/card`) instead of a pointer; cards and pointers share the 6 slots.
     */
    detail?: "graded" | "full" | "card";

    ...DevRetrievalKnobs;
    ...DevRetrievalClock;
    ...DevRetrievalExplainFlag;
  }

  /** The pack as text. Absent with `render: "json"`. */
  model DevContextRendered {
    /**
     * A first line that says this is reference material, then the memory view (when the pack has one) and
     * every item under its `[cN]` id with where it came from, its times, and what to watch for (an older
     * version, a value that was replaced). Same pack, same text, byte for byte. Nothing is added or left out.
     */
    text: string;

    /**
     * `text` counted with the pack's tokenizer. With `render: "text"` it is not part of `tokens_used`: it is a second
     * form of the same content. With `render: "compact"` it equals `tokens_used`.
     */
    tokens: int32;
  }

  model DevContextChange {
    /** `create`, `update`, `move`, or `restore`. */
    `op`: "create" | "update" | "move" | "restore";

    /** UTC, microsecond precision. */
    at: utcDateTime;
  }

  /**
   * Something to watch for in an item. `stale`: the passage is from an older version of its Entry, what it was
   * generated from has changed since, or the statement it carries was replaced by a newer one. `superseded`: a newer
   * Entry with nearly the same content replaced this one. `conflict`: another item in the pack disagrees with this
   * one. `agent_written`: an Agent wrote this version. `duplicate`: the current content of this Entry is byte for byte
   * the same as that of other Entries in the same Space that you can read, listed in `duplicate_of`. Entries you
   * cannot read are never counted, so the flag says nothing about them.
   */
  model DevContextFlag {
    /** `stale`, `superseded`, `conflict`, `agent_written`, or `duplicate`. */
    type: "stale" | "superseded" | "conflict" | "agent_written" | "duplicate";

    /** On `conflict`: the item that disagrees with this one. */
    citation_id?: string;

    /** On `agent_written`. */
    grant_id?: string;

    /**
     * On `duplicate`: the other Entries with the same content, the oldest 3. They need not be in this pack.
     * Only Entries in the same Space whose current version has exactly these bytes count; similar content does not.
     */
    @minItems(1)
    @maxItems(3)
    duplicate_of?: DevId[];
  }

  /**
   * The confirmed distilled memory a passage supports. The passage is the evidence; this is the statement distilled
   * from it. `id` and `text` are those of `GET /v2/memories/{memory_id}`, and the caller can read that memory directly.
   * Candidate, rejected, and superseded memories are never attached.
   *
   * A memory whose attribute has since taken a newer value (the user moved, changed jobs) stays confirmed and is still
   * attached: it is history, not an error. It then carries `valid_to` and `replaced_by`, and in a context pack its item
   * is flagged `stale`. Both are set only when the caller can read the newer memory.
   */
  model DevRoutedMemory {
    /** Contains `:`. Percent-encode it in a path. */
    id: DevId;

    /** The kind of memory, such as `preference` or `event`. */
    kind: string;
    /** The memory's statement. */
    text: string;
    /** When this value took effect, when that is known. */
    valid_from?: utcDateTime;

    /** When this stopped being the current value: the moment the next value took effect. Absent while current. */
    valid_to?: utcDateTime;

    /** The current value of the same attribute. Present exactly when a newer value ended this one. */
    replaced_by?: DevReplacingMemory;

    /**
     * Only on a context item with `selected_by: "knowledge"`: how many files you can read state this statement, and how
     * many independent sources they are, as the knowledge layer counts them.
     */
    sources?: DevKnowledgeFactSources;
  }

  model DevReplacingMemory {
    /** Contains `:`. Percent-encode it in a path. */
    id: DevId;

    /** The statement of the current value. */
    text: string;
  }

  model DevContextItem {
    entry_id: DevId;
    version_id: DevId;
    space_id?: DevId;
    /** Title of the Entry the passage is from. */
    title: string;

    /** A passage. For `skills`, the one-line description: read the body at `path`. */
    text: string;

    /** Identifies this item within the pack, such as `c1`. Report the items you used by it in `feedback`. */
    citation_id: string;
    source: DevContextSource;
    path?: DevPath;

    /** On an Entry ingested from a URL: that URL, to link back to the page. A file has `path` instead. */
    url?: string;

    /** When what the passage describes happened: the Entry's `occurred_at`, or for a conversation the time of its messages. Absent when the source has none. */
    occurred_at?: utcDateTime;

    /** When the version the passage was read from was written. With `occurred_at` it tells old from new. */
    modified_at?: utcDateTime;

    /**
     * The date the passage is stated as of, `YYYY-MM-DD`. Only fully written dates (year, month, and day) count, and a
     * date mentioned in the middle of a sentence never does: "since 2026-03-01 the API runs on cluster B" is a
     * statement about the present, not about 2026-03-01. The first of these wins: a date the passage marks as its own
     * ("as of", "updated", "last modified" or the Chinese equivalents before it, or "updated" after it); the date in the
     * heading of its section; a date that starts a line, list item, or clause of the passage; the date in the
     * document's front matter (`modified`, `updated`, `date`, `created`) or top heading. Where one of them holds
     * several dates, the latest that is not after the version was written is used. Absent when none of them has one: no
     * date is given rather than a wrong one. It tells an older record from a newer one when several files were written
     * at the same moment; when `occurred_at` is present, prefer that.
     */
    stated_date?: plainDate;

    /** Where `stated_date` was read: the passage `text`, a section `heading` above it, or the `document` head. */
    stated_date_from?: "text" | "heading" | "document";

    /** Present and false when a newer version than this one is live. */
    is_current_version?: false;

    /** Absent when there are none. */
    flags?: DevContextFlag[];

    /** `pending_index` means the item came from the freshness buffer, lexically only. */
    freshness?: "pending_index";

    /** On `memory` items. */
    memory_kind?: string;

    /** On `changes` items. */
    change?: DevContextChange;

    /**
     * Only on deployments with evidence-based memory enabled: the confirmed memory distilled from this
     * passage. At most one per file in a response. It counts toward `tokens_used`.
     */
    memory?: DevRoutedMemory;

    /**
     * `full`: `text` is the passage. `pointer`: `text` is one sentence of it; read the whole text by `path` (or `url`,
     * or `entry_id`) at `version_id`. `card` (only with `detail: "card"`): `text` is the Entry's summary, then
     * `Outline: …` with its top headings.
     */
    detail: "full" | "pointer" | "card";

    /**
     * Why the item is in the pack, from a fixed list: `task` (retrieval for the whole task), `clause:N` or `need:N`
     * (retrieval for the Nth clause of the task or the Nth need the planner found), `coverage:N` (the `deep` fill for
     * need N), `named_file` (named in the task), `suggested_file` (a file name the planner suggested; it passed the
     * relevance floor), `recent_change`, `standing` (a standing rule or preference), `fresh_buffer` (written, not yet
     * indexed), `skill_index`, `agent_profile`, `whole_table` or `computed_table` (an aggregate question), `knowledge`
     * (on deployments with knowledge items in the context pack: a passage replaced by the fact extracted from it that
     * covers the task; `text` is the fact's quote in this version and `memory` the fact, with `sources`). Never
     * contains task text.
     */
    selected_by: string;

    /**
     * Only when the task asks about the present state ("now", "currently", "still"): the `citation_id` of the newest
     * dated item on the same topic, which states a different value than this one. This item may be out of date; the
     * compact text says "older than [cN]", or "differs from newer [cN]" when this item has no date of its own.
     */
    newer_source?: string;

    /** Only when the request set `explain`. Not counted in `tokens_used`. */
    explain?: DevHitExplain;
  }

  model DevMemorySourceRef {
    memory_id?: DevId;
    candidate_id?: DevId;
    claim_id?: DevId;
    entry_id?: DevId;
    version_id?: DevId;
    space_id?: DevId;
    /** When the memory was recorded. */
    recorded_at: utcDateTime;
    /** When the memory took effect. */
    valid_from: utcDateTime;
  }

  model DevMemorySection {
    /** `account`, `agent`, `project`, or `usage`. */
    source: "account" | "agent" | "project" | "usage";

    /** The kind of memory, such as `preference` or `decision`. */
    kind: string;
    /** The memory itself. */
    text: string;

    /** From 0 to 1: the confidence recorded with this memory. */
    @minValue(0)
    @maxValue(1)
    confidence: float64;

    /** After this moment the memory is no longer served. Absent when it does not expire. */
    valid_until?: utcDateTime;
    /** Where the memory came from. */
    source_ref: DevMemorySourceRef;
  }

  /** The deterministic memory view: the same memories give the same bytes, whatever the task. */
  model DevMemoryView {
    /** The memories in the view, in a stable order. */
    sections: DevMemorySection[];
  }

  /**
   * Your memories that apply to this task, which the task did not ask about: "book a table for Friday" brings a
   * peanut allergy. Chosen by the task's words and meaning and by the situations the memory was written for
   * (`applies_when`). A sensitive memory needs a stronger match and never comes when the result goes to someone else (a
   * message, an email, a post); an Agent acting for you gets no account memory. Memories already in `memory_view` are
   * not repeated.
   */
  model DevMemoryForTask {
    /** At most five, strongest first. */
    sections: DevMemorySection[];
  }

  model DevContextRouteSource {
    source: DevContextSource;

    /** Tokens this source could use, after unused budget flowed in from other sources. */
    budget: int32;

    /** Tokens this source actually used. */
    used: int32;
    /** Items from this source that made it into the pack. */
    picked: int32;
    /** Candidates from this source that were left out. */
    omitted: int32;

    /** Stable code, such as `filled`, `below_relevance_floor`, or `no_file_named_in_task`. */
    why: string;
  }

  /** Explains the deterministic routing decision, generated after authorization. */
  model DevContextRoute {
    /** The purpose used, inferred from the task unless you set it. */
    purpose: DevContextPurpose;

    tier: DevContextTier;

    /**
     * Stable rule names; they never quote the task. `purpose:explicit`, `purpose:inferred:<purpose>` or
     * `purpose:planned:<purpose>`; `budget:table:<purpose>` or `budget:table:kind:<task kind>`; `tier:fast:lexical_only`;
     * `weights:caller`; `weights:feedback` when your own pack feedback shifted the shares; `scope:no_visible_space`;
     * `files:named_in_task`, `files:named_by_plan`; `source:off:<source>:<why>` for a source that was off, where `<why>` is
     * `not_agent_caller`, `weight_zero`, or `answer_default`; `planner:planned`, `planner:cache_hit`,
     * `planner:fallback:<reason>`, `planner:skipped:rerank_off`, `plan:weights:model`, `plan:weights:needs`,
     * `plan:weights_ignored:caller`; `coverage:gaps:<n>` and `coverage:filled:<n>` on `deep`; and
     * `table_aggregate:computed` or `table_aggregate:not_computed:<reason>` for a table aggregate;
     * `budget:entry_share_lifted:<source>` when no item of a source fitted under the share one file may take of it (40 %
     * for retrieved passages), so the source holds its best item, trimmed to whole sentences, within its budget. New
     * names can be added.
     */
    rules_fired: string[];

    /** Sources that were on. A source that was off is named in `rules_fired`. */
    sources: DevContextRouteSource[];

    /** Budget left empty: nothing above the relevance floor wanted it. */
    unused_tokens: int32;
  }

  model DevContextOmitted {
    /** How many qualifying passages were left out. */
    count: int32;

    /** The best score among them, or null when there is none to report. */
    max_score: float64 | null;
  }

  model DevContextScopeUsed {
    /** The Spaces that were searched. */
    space_ids: DevId[];
  }

  model DevContextResponse {
    /** Names this pack. Report what you used with `POST /v2/retrieval/context/{pack_id}/feedback`. */
    pack_id: DevId;

    /** Send it back as `have_memory_etag`. Absent when the memory source was off or the view did not fit. */
    memory_view_etag?: string;

    /** Absent when `have_memory_etag` matched. */
    memory_view?: DevMemoryView;

    /**
     * Absent when none applies, the memory source was off, or it did not fit. Depends on the task, so it is not part of
     * `memory_view_etag`. In compact text it follows the view under `Memory for this task:`, labelled `[t1]`, `[t2]`.
     */
    memory_for_task?: DevMemoryForTask;

    /** The passages picked for the task, each citable by its `citation_id`. */
    items: DevContextItem[];

    /** Which sources were used, with what budget, and why. */
    route: DevContextRoute;

    /**
     * Measured over `rendered.text` with `render: "compact"` (the default), and over this whole response with
     * `text` or `json`. Never more than `budget_tokens`.
     */
    tokens_used: int32;

    /** The budget the pack was built for. */
    budget_tokens: int32;

    /** The tokenizer `tokens_used` and `budget_tokens` are counted with. */
    tokenizer: "cl100k_base";

    /** What qualified but did not fit or fell below the relevance floor. */
    omitted: DevContextOmitted;

    /** The Spaces the pack was drawn from. */
    scope_used: DevContextScopeUsed;

    /** True when a retrieval branch degraded or the scores are not calibrated relevance. */
    partial: boolean;

    /**
     * Only when Entries in the searched Spaces are still being processed: their text may be missing from this result.
     * `GET /v2/spaces/{space_id}/processing` reports when they become searchable.
     */
    pending_processing?: DevPendingProcessing;

    /** Only when the request gave `as_of`. */
    as_of?: DevRetrievalAsOf;

    /** Only when the request set `render`. */
    rendered?: DevContextRendered;

    /** Only when the request set `explain`. */
    explain?: DevExplainSummary;

    /**
     * What the request cost, on deployments that sell prepaid tokens and only for accounts on them (absent otherwise).
     * The same figures as the `Mirabase-Tokens-*` response headers. On a streamed answer, in the `final` event.
     */
    usage?: DevRequestUsage;
  }

  model DevContextFeedbackRequest {
    /**
     * `citation_id`s from the pack that you actually used. References only, no content. Reports add up: repeating one,
     * or reporting in several calls, is safe.
     */
    @minItems(1)
    @maxItems(256)
    used_citation_ids: string[];
  }

  @example(#{ query: "launch date for version 2.4", space_ids: #["ext:user-42"], include: #["memory"], limit: 5 })
  model DevSearchRequest {
    /** What to look for, in natural language or keywords. */
    @minLength(1)
    @maxLength(1000)
    query: string;

    /**
     * Space ids; `default` names your default Space, as it does in a path. Omit to search every Space you can read; a
     * key that can read more than 200 Spaces must name them (returns 422 otherwise).
     */
    @minItems(1)
    @maxItems(64)
    space_ids?: DevSpaceRef[];

    /**
     * Restrict results to this subtree, or to this one file. Resolved in each Space searched. Empty
     * when it exists in none of them.
     */
    path?: DevPath;

    /**
     * `["memory"]` adds memory facets to the results and switches ranking to the memory profile: no relevance
     * floor, and at most one passage per Entry. The only accepted value, given once.
     */
    @minItems(1)
    @maxItems(1)
    include?: "memory"[];

    /** How many hits to return at most. This is a total, unlike a list's page size. */
    @minValue(1)
    @maxValue(50)
    limit?: int32 = 20;

    /**
     * Narrow what is searched before ranking. Combines with `path` and `space_ids`: all of them must hold.
     */
    filter?: DevRetrievalFilter;

    /**
     * As on `context`: `fast` uses no model and matches words only (scores are not relevance, `partial` is true when
     * there are hits); `standard` adds semantic search and reranking; `deep` looks at twice as many candidates and
     * reranks twice as many.
     */
    tier?: DevContextTier = "standard";

    /**
     * Keep only these optional fields on each hit. `entry_id`, `version_id`, `title`, `text`, `score`, `citation_id`
     * and `source_type` are always there. Each field once. Leave it out for every field.
     */
    @maxItems(9)
    fields?: DevSearchHitField[];

    /**
     * What the response lists. `passages` (the default) is the hits in `data`. `memories` runs the same search and
     * answers with the memory statements those hits stand for, in `memories`, with `data` empty: each statement is a
     * sentence with its source Entry, `path` or `url`, and times, so a result costs a fraction of the tokens passages
     * do. A hit that is a written memory gives that memory; a passage gives the confirmed memories distilled from it
     * (at most 5 a passage); a passage nothing was distilled from, or text not yet indexed, gives nothing, so the
     * list can be empty where passages would not be. Every other option means what it means for passages: add
     * `include: ["memory"]` to search written memories too. Each memory and each sentence appears once, and `limit`
     * caps the list. `fields` and `max_per_entry` shape passages and return 422 together with `memories`.
     */
    output?: "passages" | "memories" = "passages";

    ...DevRetrievalKnobs;
    ...DevRetrievalClock;
    ...DevRetrievalExplainFlag;
  }

  /**
   * One passage a search found, with the Entry and version it was read from, its score, and where the source lives:
   * a `path` for a file, a `url` for an ingested page.
   */
  model DevSearchHit {
    /** The Entry the passage is from. */
    entry_id: DevId;

    /** The version the passage was read from. */
    version_id: DevId;

    /** Absent on account memory, which belongs to no Space you can address. */
    space_id?: DevId;

    /** The Entry's title; for a file, its name. */
    title: string;

    /** The matching passage. */
    text: string;

    /** Comparable inside one response only. */
    score: float64;

    /** `c1`, `c2`, ... in the order of this response. */
    citation_id: string;

    /** What kind of source it is: `file`, `note`, `web`, `agent-conversation`, or a memory type. */
    source_type: string;

    /** The file's path. Absent for an Entry without one. */
    path?: DevPath;

    /** On an Entry ingested from a URL: that URL, to link back to the page. A file has `path` instead. */
    url?: string;

    /** When what the passage describes happened: the Entry's `occurred_at`, or for a conversation the time of its messages. Absent when the source has none. */
    occurred_at?: utcDateTime;

    /** When the version the passage was read from was written. With `occurred_at` it tells old from new. */
    modified_at?: utcDateTime;

    /**
     * The date the passage is stated as of, `YYYY-MM-DD`. Only fully written dates (year, month, and day) count, and a
     * date mentioned in the middle of a sentence never does: "since 2026-03-01 the API runs on cluster B" is a
     * statement about the present, not about 2026-03-01. The first of these wins: a date the passage marks as its own
     * ("as of", "updated", "last modified" or the Chinese equivalents before it, or "updated" after it); the date in the
     * heading of its section; a date that starts a line, list item, or clause of the passage; the date in the
     * document's front matter (`modified`, `updated`, `date`, `created`) or top heading. Where one of them holds
     * several dates, the latest that is not after the version was written is used. Absent when none of them has one: no
     * date is given rather than a wrong one. It tells an older record from a newer one when several files were written
     * at the same moment; when `occurred_at` is present, prefer that.
     */
    stated_date?: plainDate;

    /** Where `stated_date` was read: the passage `text`, a section `heading` above it, or the `document` head. On `search` only `text` and `document` occur. */
    stated_date_from?: "text" | "heading" | "document";

    /** `pending_index` means the match came from the freshness buffer, lexically only. */
    freshness?: "pending_index";

    /**
     * Only on deployments with evidence-based memory enabled: the confirmed memory distilled from this
     * passage. At most one per file in a response. Never on a `pending_index` hit.
     */
    memory?: DevRoutedMemory;

    /** Only when the request set `explain`. */
    explain?: DevHitExplain;
  }

  /** Entries in the request's Spaces that are not searchable yet. */
  model DevPendingProcessing {
    /** How many Entries the caller can see are still queued or being processed. */
    entries: int32;
  }

  @example(#{
    data: #[
      #{
        entry_id: "ent_01JD2M8Z4K",
        version_id: "ver_01JD2M8Z4M",
        space_id: "col_01JD2M7QK3",
        title: "plan.md",
        text: "The launch of version 2.4 moved to Friday 21 November.",
        score: 0.82,
        citation_id: "c1",
        source_type: "file",
        path: "/notes/plan.md",
        modified_at: utcDateTime.fromISO("2026-11-17T08:02:00Z"),
      }
    ],
    trace_id: "trc_01JD2M7R",
    partial: false,
  })
  model DevSearchResponse {
    /** The hits, best first. Empty with `output: "memories"`. */
    data: DevSearchHit[];

    /** Only with `output: "memories"`: the memory statements, in the order of the hits they came from. */
    memories?: DevSearchMemory[];
    trace_id: DevId;

    /** True when a retrieval branch degraded or the scores are not calibrated relevance. */
    partial: boolean;

    /** Only when the request set `explain`. */
    explain?: DevExplainSummary;

    /**
     * What the request cost, on deployments that sell prepaid tokens and only for accounts on them (absent otherwise).
     * The same figures as the `Mirabase-Tokens-*` response headers. On a streamed answer, in the `final` event.
     */
    usage?: DevRequestUsage;

    /**
     * Only when Entries in the searched Spaces are still being processed: their text may be missing from this result.
     * `GET /v2/spaces/{space_id}/processing` reports when they become searchable.
     */
    pending_processing?: DevPendingProcessing;

    /** Only when the request gave `as_of`. */
    as_of?: DevRetrievalAsOf;
  }

  /**
   * A memory statement returned by a search with `output: "memories"`, with where it came from. When both a value and
   * the value that replaced it are found, the current one comes first.
   */
  @example(#{
    id: "distill:ent_01JD2M9B2D:lives_in_hangzhou",
    kind: "profile",
    text: "User moved to Hangzhou.",
    entry_id: "ent_01JD2M9B2D",
    occurred_at: utcDateTime.fromISO("2026-10-03T09:12:00Z"),
    modified_at: utcDateTime.fromISO("2026-10-03T09:15:02Z"),
  })
  model DevSearchMemory {
    /** The memory's id, as `GET /v2/memories/{id}` takes it. A distilled memory's contains `:`; percent-encode it in a path. */
    id: string;

    /** The kind of memory, such as `preference` or `event`. */
    kind: string;

    /** The memory's statement. */
    text: string;

    /** The Entry the memory was found in: the conversation or file it was distilled from, or the written memory itself. */
    entry_id: DevId;

    /** Where that Entry lives, when it is a file. */
    path?: string;

    /** The page that Entry was ingested from, when it was a URL. */
    url?: string;

    /** When what the source says happened, when the source carried a time. */
    occurred_at?: utcDateTime;

    /** When the source version was written. */
    modified_at?: utcDateTime;

    /** When this value took effect, when that is known. */
    valid_from?: utcDateTime;

    /** When this stopped being the current value. Absent while current. */
    valid_to?: utcDateTime;

    /** The current value of the same attribute. Present exactly when a newer value ended this one. */
    replaced_by?: DevReplacingMemory;
  }

  model DevAnswerTurn {
    /** Who said it: `user` or `assistant`. */
    role: "user" | "assistant";

    /** What was said, 1 to 4000 characters. */
    @minLength(1)
    @maxLength(4000)
    content: string;
  }

  @example(#{ question: "When does version 2.4 launch?", space_ids: #["default"] })
  model DevAnswerRequest {
    /** The question to answer, 1 to 4000 characters. */
    @minLength(1)
    @maxLength(4000)
    question: string;

    /**
     * Space ids; `default` names your default Space, as it does in a path. Omit to use every Space you can read; a key
     * that can read more than 200 Spaces must name them (returns 422 otherwise).
     */
    @minItems(1)
    @maxItems(64)
    space_ids?: DevSpaceRef[];

    /** What the answer is for, as on `context`: `task`, `coding`, `research`, or `audit`. */
    purpose?: DevContextPurpose;

    /**
     * As on `context`. When you send none, an answer leaves out the `changes` and `skills` sources: they name
     * recent files and skills whatever the question is. `route.rules_fired` then lists
     * `source:off:changes:answer_default` and `source:off:skills:answer_default`. Send `weights` to include them.
     */
    weights?: DevContextWeights;

    /** How much retrieval work goes into finding the evidence, as on `context`: `fast`, `standard`, or `deep`. */
    tier?: DevContextTier = "standard";

    /** Budget for the evidence the model reads. */
    @minValue(500)
    @maxValue(16000)
    budget_tokens?: int32 = 4000;

    /**
     * Earlier turns, oldest first. A follow-up question is searched together with the question it follows.
     * When the turns add up to more than 12,000 characters, the oldest are left out.
     */
    @maxItems(10)
    history?: DevAnswerTurn[];

    /** A BCP 47 tag such as `en` or `zh-CN`. Only changes the language of `answer`. */
    @maxLength(35)
    output_language?: string;

    /**
     * Narrow the evidence the answer may draw on, as on `context`.
     */
    filter?: DevRetrievalFilter;

    /**
     * `["evidence"]` adds `evidence` to the response: every item the model read, without its text. Use it to see
     * what an answer was based on beyond the passages it cited.
     */
    @minItems(1)
    @maxItems(1)
    include?: "evidence"[];

    /**
     * True streams the answer as `text/event-stream` instead of returning one JSON body. Each event has an `id` (1, 2,
     * 3, ... in order), an `event` name, and one line of JSON in `data`:
     *
     * - `start` (`DevAnswerStreamStart`): sent once, after retrieval and before any text. It carries the `request_id`,
     *   the `pack_id`, and how much evidence the model was given. A stream that fails during retrieval has no `start`.
     * - `delta` (`DevAnswerStreamDelta`): the next piece of the answer. Append the pieces in order.
     * - `replace` (`DevAnswerStreamReplace`): sent at most once, directly before `final`, when the text streamed so far
     *   is not the final answer (the service repaired a draft that cited nothing, or the answer became an abstention).
     *   Discard the streamed text and show `final.answer`.
     * - `final` (`DevAnswer`): the same JSON this operation returns without `stream`. It is authoritative.
     * - `error` (`DevErrorResponse`): the error envelope an HTTP error would carry; its `status` is the status the
     *   request would have had. Discard the streamed text: no answer was produced. `retryable` says whether asking
     *   again can help.
     *
     * Exactly one of `final` and `error` is sent, it is the last event, and the stream closes after it. A stream that
     * ends without either was cut off: treat it as a failed request and ask again. Lines that start with `:` are
     * comments, sent when the stream opens and whenever it has been idle for 15 seconds; they keep the connection open
     * and carry nothing. A stream cannot be resumed: `id` shows the order only and `Last-Event-ID` is ignored. Ignore
     * event names you do not know; more can be added. Closing the connection cancels the answer. Authentication,
     * validation, and the wait for a free slot happen before the stream opens, so those errors are ordinary HTTP
     * responses.
     */
    stream?: boolean;

    ...DevRetrievalKnobs;
    ...DevRetrievalClock;
    ...DevRetrievalExplainFlag;
  }

  union DevAnswerStatus {
    "answered",
    "abstained",
  }

  /**
   * `no_evidence`: nothing to cite, the model was not called. `model_abstained`: the evidence does not answer it.
   * `insufficient_evidence`: the answer cited nothing even after one repair. `deadline_exceeded`: the model did not
   * finish within the answer deadline (20 seconds from the start of the request unless the deployment sets another);
   * `partial` is true and `evidence` lists what the model read, so you can read those sources or retry (a retry with
   * the same `Idempotency-Key` runs again; this result is not replayed). It is not charged the per-answer fee; its
   * model calls are charged as usual. Text already streamed is superseded by the `final` frame.
   */
  union DevAnswerAbstainReason {
    "no_evidence",
    "model_abstained",
    "insufficient_evidence",
    "deadline_exceeded",
  }

  model DevAnswerCitation {
    /** Appears as `[cN]` in `answer`. */
    citation_id: string;

    /** The Entry the passage is from. */
    entry_id: DevId;

    /** The version the passage was read from. */
    version_id: DevId;

    /** The Space of that Entry. Absent on account memory. */
    space_id?: DevId;

    /** The file's path. Absent for an Entry without one. */
    path?: DevPath;

    /** On an Entry ingested from a URL: that URL, to link back to the page. A file has `path` instead. */
    url?: string;

    /** When what the passage describes happened: the Entry's `occurred_at`, or for a conversation the time of its messages. Absent when the source has none. */
    occurred_at?: utcDateTime;

    /** When the version the passage was read from was written. With `occurred_at` it tells old from new. */
    modified_at?: utcDateTime;

    /**
     * The date the passage is stated as of, `YYYY-MM-DD`. Only fully written dates (year, month, and day) count, and a
     * date mentioned in the middle of a sentence never does: "since 2026-03-01 the API runs on cluster B" is a
     * statement about the present, not about 2026-03-01. The first of these wins: a date the passage marks as its own
     * ("as of", "updated", "last modified" or the Chinese equivalents before it, or "updated" after it); the date in the
     * heading of its section; a date that starts a line, list item, or clause of the passage; the date in the
     * document's front matter (`modified`, `updated`, `date`, `created`) or top heading. Where one of them holds
     * several dates, the latest that is not after the version was written is used. Absent when none of them has one: no
     * date is given rather than a wrong one. It tells an older record from a newer one when several files were written
     * at the same moment; when `occurred_at` is present, prefer that.
     */
    stated_date?: plainDate;

    /** Where `stated_date` was read: the passage `text`, a section `heading` above it, or the `document` head. */
    stated_date_from?: "text" | "heading" | "document";

    /** The Entry's title; for a file, its name. */
    title: string;

    /** Which context source supplied the passage. */
    source: DevContextSource;

    /** The passage the model read. */
    text: string;

    /** Only when the request set `explain`. */
    explain?: DevHitExplain;
  }

  /** One item the model read, as a citation without its `text`. */
  model DevAnswerEvidence {
    /** The id the model could cite it by. */
    citation_id: string;

    /** The Entry the passage is from. */
    entry_id: DevId;

    /** The version the passage was read from. */
    version_id: DevId;

    /** The Space of that Entry. Absent on account memory. */
    space_id?: DevId;

    /** The file's path. Absent for an Entry without one. */
    path?: DevPath;

    /** On an Entry ingested from a URL: that URL. */
    url?: string;

    /** As on a citation. */
    occurred_at?: utcDateTime;

    /** As on a citation. */
    modified_at?: utcDateTime;

    /** As on a citation. */
    stated_date?: plainDate;

    /** As on a citation. */
    stated_date_from?: "text" | "heading" | "document";

    /** The Entry's title; for a file, its name. */
    title: string;

    /** Which context source supplied the passage. */
    source: DevContextSource;

    /** Only when the request set `explain`. */
    explain?: DevHitExplain;
  }

  @example(#{
    status: "answered",
    answer: "Version 2.4 launches on Friday 21 November [c1].",
    citations: #[
      #{
        citation_id: "c1",
        entry_id: "ent_01JD2M8Z4K",
        version_id: "ver_01JD2M8Z4M",
        space_id: "col_01JD2M7QK3",
        path: "/notes/plan.md",
        modified_at: utcDateTime.fromISO("2026-11-17T08:02:00Z"),
        title: "plan.md",
        source: "knowledge",
        text: "The launch of version 2.4 moved to Friday 21 November.",
      }
    ],
    evidence_count: 1,
    pack_id: "trc_01JD2M7R",
    partial: false,
    route: #{
      purpose: "task",
      tier: "standard",
      rules_fired: #[],
      sources: #[#{ source: "knowledge", budget: 4000, used: 38, picked: 1, omitted: 0, why: "matched the question" }],
      unused_tokens: 3962,
    },
  })
  model DevAnswer {
    /** `answered`, or `abstained` when the evidence did not support an answer. */
    status: DevAnswerStatus;

    /** Empty when abstained. Cites evidence as `[cN]`. */
    answer: string;

    /** Present when abstained. */
    reason?: DevAnswerAbstainReason;

    /** Only the evidence `answer` cites, in order of first citation. */
    citations: DevAnswerCitation[];

    /**
     * When the request has `include: ["evidence"]`, and always with `reason: "deadline_exceeded"`: every item the model
     * read, in the order it read them.
     */
    evidence?: DevAnswerEvidence[];

    /** Items the model was given. */
    evidence_count: int32;

    /** Report what you used with `POST /v2/retrieval/context/{pack_id}/feedback`. */
    pack_id: DevId;

    /** True when a retrieval branch degraded, so evidence may be missing. */
    partial: boolean;

    /** Only when Entries in the searched Spaces are still being processed: the answer may lack them. */
    pending_processing?: DevPendingProcessing;

    /** Only when the request gave `as_of`. */
    as_of?: DevRetrievalAsOf;

    /** How the evidence was chosen, as on a context pack. */
    route: DevContextRoute;

    /** Only when the request set `explain`. */
    explain?: DevAnswerExplain;

    /**
     * What the request cost, on deployments that sell prepaid tokens and only for accounts on them (absent otherwise).
     * The same figures as the `Mirabase-Tokens-*` response headers. On a streamed answer, in the `final` event.
     */
    usage?: DevRequestUsage;
  }

  /** `data` of the `start` event of a streamed answer: what is known once retrieval is done, before any text. */
  @example(#{ request_id: "req_01JD2M7Q", pack_id: "trc_01JD2M7R", evidence_count: 6, partial: false })
  model DevAnswerStreamStart {
    /** The request's id, the same as the `X-Request-Id` response header. Quote it when you report a problem. */
    request_id: string;

    /** The same `pack_id` the `final` event carries. */
    pack_id: DevId;

    /** Items the model is given. 0 means the answer will be an abstention with reason `no_evidence`. */
    evidence_count: int32;

    /** True when a retrieval branch degraded, so evidence may be missing. */
    partial: boolean;

    /** Only when the request has `include: ["evidence"]`: every item the model reads, the same list `final` carries. */
    evidence?: DevAnswerEvidence[];
  }

  /** `data` of a `delta` event of a streamed answer. */
  @example(#{ text: "The launch moved to " })
  model DevAnswerStreamDelta {
    /** The next piece of the answer. Append it to the pieces before it. */
    text: string;
  }

  /** `data` of the `replace` event of a streamed answer: an empty object. The text streamed so far is void. */
  model DevAnswerStreamReplace {}

  /**
   * `code` is `evidence_changed`: something this response relied on changed while it was built. Retry. On `context`
   * the service has already rebuilt the pack once before it answers this.
   */
  model DevEvidenceChangedError {
    @statusCode _: 409;
    @body body: DevErrorResponse;
  }

  /** `code` is `deadline_exceeded`: retrieval did not finish within the tier's deadline. Retry, or use a faster tier. */
  model DevDeadlineExceededError {
    @statusCode _: 504;
    @body body: DevErrorResponse;
  }

  /** The request headers of the billable reads (search, context, answer), with `Idempotency-Key` for retries. */
  model DevBillableReadHeaders {
    ...DevRequestHeaders;

    /**
     * Send the same value on every retry of one call. Within 24 hours, the same key, API key (or principal), operation
     * and body: search and context run again and are charged once; answer replays the first answer, streamed or not,
     * with no retrieval and no model call. An answer is answered and charged again instead once what it cites can no
     * longer be read by the caller or is no longer current, or after the account writes, corrects or forgets a memory,
     * approves or undoes a consolidation, purges an Entry or deletes a Space. The same key with a different body is a new
     * request, charged again, never 409. 1 to 512 visible ASCII characters, otherwise 422 `validation_error`.
     */
    @header("Idempotency-Key")
    idempotencyKey?: DevIdempotencyKey;
  }

  alias DevRetrievalErrors = DevReadErrors | DevEvidenceChangedError | DevDeadlineExceededError;

  @route("/v2/retrieval")
  @tag("Retrieval")
  interface Retrieval {
    @post
    @route("/context")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:read")
    @doc("The service picks and budgets sources for a task. The result explains its choices in `route`. Shares the per-principal concurrency limit described on `search`. When the task asks for a sum, a count, an average, or the largest or smallest value over a table you can read, the service computes it over the whole table by fixed rules, without a model, for up to 3 tables. The result is an item of its own, placed first in its source and citing the table's Entry and version, and `route.rules_fired` includes `table_aggregate:computed`. The service computes only when it understands every word of the task and the table suits the calculation; otherwise it records `table_aggregate:not_computed:<reason>` and still returns the rows as evidence. Rows, cells, and time per request are capped, and past a cap nothing is computed. `answer` uses the same item. Needs `knowledge:read`.")
    @summary("Build context")
    @opExample(
      #{ parameters: #{ body: #{ task: "Draft the launch announcement", space_ids: #["default"], budget_tokens: 2000, render: "compact" } } },
      #{ title: "Build a compact context pack" }
    )
    buildContext(@body body: DevContextRequest, ...DevBillableReadHeaders):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevContextResponse; } | DevRetrievalErrors;

    @post
    @route("/context/{pack_id}/feedback")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:read")
    @doc("Report which items of a pack were used. A citation that is not in the pack returns 422 `unknown_citation`. Needs `knowledge:read`.")
    @summary("Send context feedback")
    contextFeedback(
      @path pack_id: DevId,
      @body body: DevContextFeedbackRequest,
      ...DevRequestHeaders,
    ): { @statusCode _: 204; ...DevRateLimitHeaders; } | DevReadErrors | { @statusCode _: 409; @body body: DevErrorResponse; };

    @post
    @route("/answer")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:read knowledge:answer")
    @doc("Answer a question from the evidence `context` would pick, citing it as `[cN]`. Needs `knowledge:read` and `knowledge:answer`. The model is told when each passage was written and, when known, the date its content is from (`occurred_at`, else `stated_date`); for a question about the present state (\"now\", \"currently\", or the same in Chinese), passages on the same topic are ordered newest first. With `stream: true`, the 200 response is `text/event-stream`: `x-mirabase-sse-events` on this operation names the model of each event's `data`, and `stream` on the request describes the order. A generated client keeps the JSON type for the call without `stream`. Up to `answer_concurrency` answers (at `GET /v2/limits`, 3 by default) run at a time per principal, across all of its keys; another waits up to 10 seconds, then returns 429 `rate_limited` with `limit: \"concurrency\"`. 502 `model_failed` and 503 `answer_unavailable` are worth retrying later. 503 `answer_not_configured` means this deployment has no answer model, so a retry does not help: build the context and run your own model.")
    @summary("Answer with citations")
    @opExample(
      #{ parameters: #{ body: #{ question: "When is the launch, and who owns the checklist?", space_ids: #["default"] } } },
      #{ title: "Answer from one Space" }
    )
    @extension(
      "x-mirabase-sse-events",
      #{
        start: "DevAnswerStreamStart",
        delta: "DevAnswerStreamDelta",
        replace: "DevAnswerStreamReplace",
        final: "DevAnswer",
        error: "DevErrorResponse",
      }
    )
    answer(@body body: DevAnswerRequest, ...DevBillableReadHeaders):
      | { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevAnswer; }
      | {
        @statusCode _: 200;
        ...DevRateLimitHeaders;
        @header("Content-Type") contentType: "text/event-stream";

        /** With `stream: true`: server-sent events, as described on `stream` in the request. */
        @body body: string;
      }
      | DevRetrievalErrors
      | { @statusCode _: 502; @body body: DevErrorResponse; };

    @post
    @route("/search")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:read")
    @doc("Search for `query` in the sources you choose. A write is searchable lexically on the next request. Besides the request rate, each principal has a limit on how many searches and context calls run at once (`retrieval_concurrency`, or `agent_retrieval_concurrency` for an Agent, at `GET /v2/limits`). A call over the limit waits on the server for a free slot, up to five seconds by default, and returns 429 `rate_limited` with `limit: \"concurrency\"` only when none frees up in that time; then retry after `Retry-After`. The account-wide total (`tenant_retrieval_concurrency`) does not queue: a call over it returns 429 at once. Needs `knowledge:read`.")
    @summary("Search")
    @opExample(
      #{
        parameters: #{ body: #{ query: "When is the launch?", space_ids: #["default"], limit: 5 } },
        returnType: #{
          _: 200,
          responseRequestId: "req_01JD2M7Q",
          rateLimitLimit: 600,
          rateLimitRemaining: 599,
          rateLimitReset: 60,
          tokensCharged: 0,
          tokensReserved: 0,
          tokensRemaining: 1000000,
          body: #{
            data: #[
              #{
                entry_id: "ent_01JD2M8Z4K",
                version_id: "ver_01JD2M8Z4M",
                space_id: "col_01JD2M7QK3",
                title: "launch.md",
                text: "The launch is on March 14. Tina owns the checklist.",
                score: 0.82,
                citation_id: "c1",
                source_type: "file",
                path: "/notes/launch.md",
                modified_at: utcDateTime.fromISO("2026-11-17T08:02:00Z"),
              }
            ],
            trace_id: "trc_01JD2M7R",
            partial: false,
          },
        },
      },
      #{ title: "Search one Space" }
    )
    search(@body body: DevSearchRequest, ...DevBillableReadHeaders):
      { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevSearchResponse; } | DevRetrievalErrors;
  }
}
