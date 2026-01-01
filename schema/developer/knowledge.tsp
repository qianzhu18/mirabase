import "@typespec/http";
import "@typespec/openapi";
import "@typespec/openapi3";
import "./common.tsp";
import "./entries.tsp";
import "./retrieval.tsp";
import "./usage-control.tsp";

using TypeSpec.Http;
using TypeSpec.OpenAPI;

namespace MirabaseDev {
  /**
   * The kind of a source in the map: `document` (Markdown, plain text and other documents), `table` (CSV, spreadsheets,
   * or any file with a table), `web_page`, `pdf`, `slides`, `image`, `audio`, `video`, `text` (a text written through
   * `ingest`). More kinds may be added.
   */
  union DevKnowledgeSourceKind {
    "document",
    "table",
    "web_page",
    "pdf",
    "slides",
    "image",
    "audio",
    "video",
    "text",
  }

  /**
   * What needs attention. `failed`: processing failed. `duplicate`: another document holds the same bytes.
   * `superseded`: another document replaced this one. `not_extracted`: no facts were extracted from it yet, or none will
   * be.
   */
  union DevKnowledgeAttentionKind {
    "failed",
    "duplicate",
    "superseded",
    "not_extracted",
  }

  /** How far fact extraction has got over the documents of the Space you can read. */
  model DevKnowledgeCoverage {
    /**
     * `on`: this deployment extracts facts from documents. `off` and `unavailable` both mean it does not: `off` is what
     * an unrestricted `tenant_admin` key sees, `unavailable` what every other caller sees.
     */
    extraction: "on" | "off" | "unavailable";

    /** Documents facts should be extracted from: every document you can read that is not excluded from memory. */
    sources: int32;

    extracted: int32;
    pending: int32;
    failed: int32;
    skipped: int32;

    /** When the oldest pending document was written. */
    oldest_pending_at?: utcDateTime;

    /** Extraction is paused for the account until then. Only to callers who may see account state. */
    paused_until?: utcDateTime;
  }

  model DevKnowledgeFolder {
    /** A top-level folder, such as `/specs`. */
    path: string;

    /** Sources under it you can read. */
    count: int32;
  }

  model DevKnowledgeSources {
    /** Sources you can read: files, web pages and texts. */
    files: int32;

    /**
     * The same sources counted once per independent origin: byte-identical copies, a copy and its origin, and a
     * document and the one that replaced it count as one. Only sources you can read take part.
     */
    independent: int32;

    last_written_at?: utcDateTime;

    /** Sources per kind; a kind with none is left out. Keys are `DevKnowledgeSourceKind` values. */
    kinds: Record<int32>;

    /** The top-level folders with the most sources, most first. */
    folders: DevKnowledgeFolder[];
  }

  /** One sheet of a table in the current version of a document. */
  model DevKnowledgeTable {
    /** `table:<entry_id>:<sheet index>`. Pass it to `GET /v2/knowledge/items/{item_id}`. */
    id: string;

    type: "table";
    entry_id: DevId;
    version_id: DevId;
    path?: string;

    /** The sheet's name, when the file names its sheets. */
    sheet?: string;

    /** Data rows; the header row is not counted. */
    rows: int32;

    columns: int32;

    /** Header names, or column letters when no header row was detected. */
    column_names: string[];

    /** False when no header row was detected: `column_names` are column letters. */
    header_detected: boolean;

    written_at?: utcDateTime;
  }

  model DevKnowledgeFactCount {
    /** Distinct document facts you can read: the same statement in several files counts once. */
    count: int32;
  }

  model DevKnowledgeTables {
    count: int32;

    /** The first tables, by path: 10 with `view=compact`, 50 with `view=full`, fewer when the budget cuts them. */
    items: DevKnowledgeTable[];
  }

  model DevKnowledgeAttentionCounts {
    failed: int32;

    /** Groups of documents with the same bytes. */
    duplicate_groups: int32;

    superseded: int32;
    not_extracted: int32;
  }

  /**
   * Where a topic's name comes from. `model`: generated from the topic's facts. `owner`: set by the Space owner.
   * `neutral`: a generated stand-in made from the titles of files you can read, given when you cannot read every fact
   * (or file) the stored name was made from.
   */
  union DevKnowledgeTopicLabelSource {
    "model",
    "owner",
    "neutral",
  }

  /**
   * A topic: a grouping of document facts the service computed in the background (one file's facts may fall in
   * different topics). Its name is not a statement of any source; treat a `model` or `neutral` name as
   * system-generated. A generated name or description that a forget request in effect covers is not returned: the
   * topic shows its `neutral` name and no description until it is named again. Every count is over the facts you can
   * read: a fact forgotten, corrected, rejected, merged away or whose file is in the trash leaves the counts at once.
   * List a topic's facts with `GET /v2/spaces/{space_id}/knowledge/items?type=fact&topic={id}`.
   */
  model DevKnowledgeTopic {
    /** `kt_…`, stable while the topic's core stays. Not a knowledge item id. */
    id: string;

    label: string;
    label_source: DevKnowledgeTopicLabelSource;

    /** A generated description, only with `view=full` and a `model` name. */
    description?: string;

    /** Facts of the topic you can read, counted like `facts.count`: the same statement in several files counts once. */
    facts: int32;

    /** Independent sources among those files (copies count once). */
    sources: int32;

    /** Source files of those facts. */
    files: int32;
  }

  model DevKnowledgeTopics {
    /** Topics with at least one fact you can read. */
    count: int32;

    /** The first topics: 8 with `view=compact`, 30 with `view=full`, fewer when the budget cuts them. */
    items: DevKnowledgeTopic[];
  }

  /** What a Space holds, as counts over what you can read. Nothing is generated: every count is read when you ask. */
  @example(#{
    space_id: "spc_01JD2M7Q",
    map_id: "km1.3f9a2c41d0b87e5a6c12f004",
    as_of: utcDateTime.fromISO("2026-11-30T08:12:00Z"),
    coverage: #{ extraction: "on", sources: 12, extracted: 11, pending: 1, failed: 0, skipped: 0 },
    sources: #{
      files: 14,
      independent: 12,
      last_written_at: utcDateTime.fromISO("2026-11-30T08:12:00Z"),
      kinds: #{ document: 9, table: 3, pdf: 2 },
      folders: #[#{ path: "/specs", count: 8 }, #{ path: "/reports", count: 6 }],
    },
    facts: #{ count: 87 },
    tables: #{
      count: 3,
      items: #[
        #{
          id: "table:ent_01JD2M7Q:0",
          type: "table",
          entry_id: "ent_01JD2M7Q",
          version_id: "ver_01JD2M7R",
          path: "/reports/orders-2026.csv",
          rows: 60,
          columns: 5,
          column_names: #["date", "region", "product", "units", "revenue"],
          header_detected: true,
        }
      ],
    },
    attention: #{ failed: 0, duplicate_groups: 1, superseded: 1, not_extracted: 1 },
    truncated: false,
    tokens: 312,
  })
  model DevKnowledgeMap {
    space_id: DevId;

    /** A digest of the map's content. It is also the `ETag`; equal maps have equal ids. */
    map_id: string;

    /** The latest write or fact among what the map counts. Absent on an empty Space. */
    as_of?: utcDateTime;

    coverage: DevKnowledgeCoverage;
    sources: DevKnowledgeSources;
    facts: DevKnowledgeFactCount;
    tables: DevKnowledgeTables;
    attention: DevKnowledgeAttentionCounts;

    /** Only on deployments that group sources into topics: the topics with a source you can read. */
    topics?: DevKnowledgeTopics;

    /** Count fields that reached 10,000 and read as 10,000, such as `facts.count`. Absent when none did. */
    capped?: string[];

    /** True when tables, folders, topics or kinds were left out by the view or to stay within `budget_tokens`. */
    truncated: boolean;

    /** Tokens of this response body. */
    tokens: int32;

    /** With `truncated`: where to read the rest. */
    next?: string;
  }

  /** The dates of a fact. `stated_date` is given only when the quote itself names that day. */
  model DevKnowledgeDates {
    /** The day the quote states, `YYYY-MM-DD`. */
    stated_date?: string;

    /** When the source says it happened, as set on its Entry. */
    occurred_at?: utcDateTime;

    /** When the source was written. */
    written_at?: utcDateTime;
  }

  model DevKnowledgeFactSources {
    /** Files that state the fact. */
    files: int32;

    /** The same files counted once per independent origin (copies count once). */
    independent: int32;
  }

  /**
   * One statement your documents make, merged across the files that state it. A document fact is a memory distilled
   * from a file, a text or a web page, in the project cell.
   */
  model DevKnowledgeFact {
    /** `fact:<memory_id>`. */
    id: string;

    type: "fact";

    /** The memory behind the item: use it on `GET /v2/memories/{memory_id}`. */
    memory_id: DevId;

    text: string;

    /** The memory's kind, such as `fact` or `profile`. */
    kind: string;

    status: "confirmed" | "candidate";
    sources: DevKnowledgeFactSources;

    /** A short quote from one source. */
    quote?: string;

    dates: DevKnowledgeDates;

    /** The `evidence_id` of the quote, also listed with `view=evidence`. */
    evidence_ref?: string;

    /**
     * Only when listing a topic's facts (`topic`): the source files of the statement you can read, at most five, with
     * their paths. Open one with `GET /v2/entries/{entry_id}`.
     */
    files?: DevKnowledgeRelatedSource[];
  }

  model DevKnowledgeRelatedSource {
    entry_id: DevId;
    path?: string;
  }

  model DevKnowledgeAttentionLinks {
    /** `GET /v2/entries/{entry_id}`. */
    entry: string;

    /** `GET /v2/entries/{entry_id}/processing`. */
    processing: string;
  }

  /** A document that needs attention. */
  model DevKnowledgeAttention {
    /** `attention:<kind>:<entry_id>`. */
    id: string;

    type: "attention";
    kind: DevKnowledgeAttentionKind;
    entry_id: DevId;
    path?: string;

    /** `duplicate`: the other documents with the same bytes. `superseded`: the document that replaced this one. */
    related?: DevKnowledgeRelatedSource[];

    /** `not_extracted`: where extraction stands for this document. */
    extraction?: "pending" | "failed" | "skipped";

    links: DevKnowledgeAttentionLinks;
  }

  /** A passage a search by meaning found that carries no fact or table: only with `query`. */
  model DevKnowledgePassage {
    /** `passage:<citation_id>`. Not accepted by `GET /v2/knowledge/items/{item_id}`. */
    id: string;

    type: "passage";
    entry_id: DevId;
    version_id: DevId;
    path?: string;
    url?: string;
    text: string;
    citation_id: string;
  }

  /** A knowledge item: a fact, a table, a document that needs attention, or (only with `query`) a passage. */
  @discriminated(#{ envelope: "none", discriminatorPropertyName: "type" })
  union DevKnowledgeItem {
    fact: DevKnowledgeFact,
    table: DevKnowledgeTable,
    attention: DevKnowledgeAttention,
    passage: DevKnowledgePassage,
  }

  /**
   * A page of knowledge items. A literal list (without `query`) pages with `next_cursor`. A search by meaning (with
   * `query`) is not paged and carries `trace_id`.
   */
  /**
   * Something the facts of a Space name: the subject or the object of a fact, such as a person, a place or a product.
   * Every value is computed from the facts you can read: an entity none of whose facts you can read is never listed.
   */
  model DevKnowledgeEntity {
    /** Starts with `ent_`. Stable for the same name across Spaces of the account. */
    id: DevId;

    /** The name as one of your facts spells it. */
    name: string;

    /** The kind of entity, when the extractor classified it. Absent today: entities are not classified yet. */
    kind?: string;

    /** Facts you can read that name it: distilled facts of the project memory, confirmed or candidate. */
    fact_count: int32;

    /** When the earliest evidence of those facts was observed. */
    first_seen_at?: utcDateTime;

    /** When the latest evidence of those facts was observed. */
    last_seen_at?: utcDateTime;
  }

  model DevKnowledgeEntityPage {
    space_id: DevId;

    /** Most facts first, then by name. */
    data: DevKnowledgeEntity[];

    /** Pass it as `cursor` for the next page. Absent on the last page. */
    next_cursor?: DevCursor;

    /** Present and true when the Space has more than 10,000 entities and the list stops there. */
    capped?: true;
  }

  /** A fact that names the entity, with its quote and source. */
  model DevKnowledgeEntityFact {
    /** The memory id of the fact, readable at `GET /v2/memories/{memory_id}`. */
    memory_id: DevId;

    space_id: DevId;
    text: string;
    kind: string;
    status: "confirmed" | "candidate";

    /** The words of the source the fact was taken from. */
    quote?: string;

    /** The Entry the fact was taken from, and its path when it is a file. */
    source: DevKnowledgeEntitySource;

    first_seen_at?: utcDateTime;
    last_seen_at?: utcDateTime;
  }

  model DevKnowledgeEntitySource {
    entry_id: DevId;
    path?: string;
  }

  model DevKnowledgeEntityDetail {
    ...DevKnowledgeEntity;

    /** The facts you can read that name it, latest evidence first. */
    facts: DevKnowledgeEntityFact[];

    /** Pass it as `cursor` for the next page of facts. Absent on the last page. */
    next_cursor?: DevCursor;
  }

  model DevKnowledgeItemPage {
    data: DevKnowledgeItem[];

    /** Pass it as `cursor` for the next page. Absent on the last page and with `query`. */
    next_cursor?: DevCursor;

    /** True when items were left out to stay within `budget_tokens`; `next_cursor` then starts at the first one. */
    truncated: boolean;

    /** Tokens of `data`. */
    tokens: int32;

    /** Present and true when the list reached 10,000 items and stops there. */
    capped?: true;

    /** With `query`: the retrieval trace, readable at `GET /v2/retrieval/traces/{trace_id}`. */
    trace_id?: DevId;

    /** With `query`: present and true when part of the search failed or timed out. */
    partial?: true;

    /** With `query`, on deployments that sell prepaid tokens: what the search cost. */
    usage?: DevRequestUsage;
  }

  /** One quote behind a fact, located in the version it cites. */
  model DevKnowledgeEvidence {
    /** Stays the same while the quote stays in the file, across new versions. */
    evidence_id: string;

    entry_id: DevId;
    version_id: DevId;
    path?: string;
    quote?: string;

    /** Code-point offsets of the quote in the version's text, usable as `offset` with `view=text`. */
    char_start?: int32;

    char_end?: int32;

    /** Up to `window` characters before the quote. Absent when `window` is 0, as it always is for a console session. */
    window_before?: string;

    /** Up to `window` characters after the quote. Absent when `window` is 0, as it always is for a console session. */
    window_after?: string;

    /** The quote is not found in the newest version of its source; it stands in the version given. */
    stale: boolean;
  }

  /** A fact item by id; with `view=evidence` every quote behind it. */
  model DevKnowledgeFactDetail {
    ...DevKnowledgeFact;

    /** Only with `view=evidence`. */
    evidence?: DevKnowledgeEvidence[];

    /** True when quotes were left out to stay within `budget_tokens`. */
    truncated: boolean;

    /** Tokens of this response body. */
    tokens: int32;
  }

  /** The type of a column as the aggregate reads it. */
  model DevKnowledgeColumnType {
    name: string;

    /** The column's letter, such as `C`. */
    letter: string;

    /**
     * `number`, `date`, `text`, `empty`, or `number_malformed` / `date_malformed` for a column of numbers or dates with
     * values that do not parse. Only `number` columns can be summed, averaged or compared; only `date` columns filter by
     * date.
     */
    type: string;

    unit?: string;
    currency?: string;
  }

  /** A table item by id. */
  model DevKnowledgeTableDetail {
    ...DevKnowledgeTable;

    /** The column types, when the table can be aggregated. Absent otherwise. */
    column_types?: DevKnowledgeColumnType[];

    truncated: boolean;
    tokens: int32;
  }

  /** An attention item by id. */
  model DevKnowledgeAttentionDetail {
    ...DevKnowledgeAttention;
    truncated: boolean;
    tokens: int32;
  }

  @discriminated(#{ envelope: "none", discriminatorPropertyName: "type" })
  union DevKnowledgeItemDetail {
    fact: DevKnowledgeFactDetail,
    table: DevKnowledgeTableDetail,
    attention: DevKnowledgeAttentionDetail,
  }

  /** Keep the rows whose cell in `column` equals one of `equals` (case and width folded). */
  model DevKnowledgeAggregateFilter {
    @minLength(1)
    @maxLength(200)
    column: string;

    @minItems(1)
    @maxItems(50)
    equals: string[];
  }

  /** Keep the rows whose date in `column` falls in that year, month or day. */
  model DevKnowledgeAggregateDate {
    @minLength(1)
    @maxLength(200)
    column: string;

    @minValue(1)
    @maxValue(9999)
    year?: int32;

    @minValue(1)
    @maxValue(12)
    month?: int32;

    @minValue(1)
    @maxValue(31)
    day?: int32;
  }

  /** A column is named by its header (case and width folded) or by its letter. */
  @example(#{ `op`: "sum", column: "units", filter: #[#{ column: "region", equals: #["Singapore"] }], date: #{ column: "date", year: 2026, month: 10 } })
  model DevKnowledgeAggregateRequest {
    /** A version of the document. Default: its current version. */
    @minLength(1)
    @maxLength(128)
    version_id?: DevId;

    /** A sheet by name or by index from 0. Default: the first sheet. */
    sheet?: string | int32;

    `op`: "sum" | "count" | "average" | "max" | "min";

    /** The column to compute over. Required for every `op` but `count`. */
    @minLength(1)
    @maxLength(200)
    column?: string;

    @maxItems(8)
    filter?: DevKnowledgeAggregateFilter[];

    date?: DevKnowledgeAggregateDate;

    /** One value per distinct value of this column, largest first. Only with `sum` and `count`. */
    @minLength(1)
    @maxLength(200)
    group_by?: string;
  }

  model DevKnowledgeAggregateGroup {
    label: string;

    /** An exact decimal, as a string. */
    value: string;

    /** Rows in the group. */
    rows: int32;
  }

  model DevKnowledgeAggregateConditionDate {
    column: string;
    year?: int32;
    month?: int32;
    day?: int32;
  }

  model DevKnowledgeAggregateConditionFilter {
    column: string;

    /** The values as compared: case and width folded. */
    equals: string[];
  }

  /** The conditions applied, with columns by header name. */
  model DevKnowledgeAggregateConditions {
    filter: DevKnowledgeAggregateConditionFilter[];
    date?: DevKnowledgeAggregateConditionDate;
  }

  /** The result, computed over every data row with exact decimal arithmetic. No model is called. */
  @example(#{
    computed: true,
    `op`: "sum",
    column: "units",
    value: "1320",
    rows_matched: 14,
    rows_total: 60,
    conditions: #{ filter: #[#{ column: "region", equals: #["singapore"] }], date: #{ column: "date", year: 2026, month: 10 } },
    entry_id: "ent_01JD2M7Q",
    version_id: "ver_01JD2M7R",
    sheet_index: 0,
  })
  model DevKnowledgeAggregateResult {
    computed: true;
    `op`: "sum" | "count" | "average" | "max" | "min";

    /** The column computed over, by header name. Absent for `count`. */
    column?: string;

    group_by?: string;

    /** The result as an exact decimal string. Absent with `group_by`. */
    value?: string;

    /** `average` only: whether `value` is exact or rounded. */
    exact?: boolean;

    /** `average` only: the sum it divides. */
    total?: string;

    /** `average` only: the rows it divides by. */
    count?: int32;

    /** `max` and `min`: the row numbers holding the value. With `group_by` see `groups`. */
    rows?: int32[];

    /** With `group_by`: up to 100 groups, largest first. */
    groups?: DevKnowledgeAggregateGroup[];

    /** With `group_by`: the number of groups when more than 100. */
    groups_total?: int32;

    unit?: string;
    currency?: string;
    rows_matched: int32;
    rows_total: int32;

    /** Matching rows left out because the column was empty in them. */
    rows_skipped_empty?: int32;

    /** Rows that repeat another row exactly; they are counted. */
    duplicate_rows?: int32;

    /** Row numbers of total or subtotal rows, left out of the computation. */
    summary_rows_excluded?: int32[];

    conditions: DevKnowledgeAggregateConditions;
    entry_id: DevId;
    version_id: DevId;
    sheet?: string;
    sheet_index: int32;
  }

  /**
   * `code` is `table_not_computable`: the table or the request cannot be computed exactly. The message ends with a
   * fixed reason: the table's shape (`table_truncated`, `no_header_row`, `merged_cells`, `hidden_rows_or_columns`,
   * `no_data_rows`, `duplicate_headers`, `incomplete_header`, `summary_rows`, `non_record_rows`, `duplicate_rows`),
   * its size (`row_cap`, `cell_cap`, `time_budget`), the column (`not_numeric`, `malformed_column`,
   * `non_additive_column`, `not_a_date_column`, `unparseable_dates`), `group_op_unsupported`, or `no_matching_rows`.
   * Read the rows with `GET /v2/entries/{entry_id}/content?view=table` instead.
   */
  model DevTableNotComputableError {
    @statusCode _: 422;
    @body body: DevErrorResponse;
  }

  // ── Source dossier ──────────────────────────────────────────────────────────────────────────────────────────────

  /** How a version came to be. */
  union DevDossierOperation {
    "create",
    "update",
    "revert",
    "copy",
    "merge",
    "proposal_accept",
  }

  /**
   * One stored version and who stored it. Who (principal, key, client) is given for every version only to callers who
   * may read the request log (`tenant_admin` with `knowledge:manage`, not narrowed); everyone else sees it on their own
   * versions only.
   */
  model DevDossierVersion {
    version_id: DevId;
    written_at: utcDateTime;
    operation: DevDossierOperation;
    session_id?: string;
    principal_id?: DevId;
    key_id?: DevId;
    key_name?: string;

    /** The client family, such as `sdk-ts`, `mcp` or `console`. */
    client?: string;

    /** The client's own name, such as an MCP client's. */
    client_name?: string;

    client_version?: string;

    /** How the version's bytes were written; absent on versions written before 2026-12-04. */
    edit?: DevVersionEdit;
  }

  model DevDossierStoredBy {
    /** Versions of the Entry you can read. */
    versions: int32;

    /** Present and true when only the latest 50 versions are listed. */
    truncated?: true;

    /** Newest first. */
    data: DevDossierVersion[];
  }

  model DevDossierMetadata {
    title: string;
    path?: string;
    url?: string;
    source_type?: string;
    media_type: string;
    size_bytes?: int64;
    sha256?: string;

    /** The Entry's `metadata`. */
    labels: DevMetadata;

    occurred_at?: utcDateTime;
    memory_exclude: boolean;
  }

  /** One processor of a job, by stage. */
  model DevDossierProcessor {
    stage: string;

    /**
     * A neutral label such as `ocr`, `transcription`, `embedding:1024`, `summarize` or `distill`. The provider and model
     * are given only where the deployment enables it.
     */
    processor: string;

    calls: int32;
    errors: int32;
    outcome: "ok" | "error" | "partial";
    tokens?: int64;

    /** Units the processor reported, such as pages or seconds. */
    units?: Record<float64>;

    /** Total latency of the calls. */
    latency_ms?: int64;

    provider?: string;
    `model`?: string;
  }

  model DevDossierJob {
    job_id: DevId;
    stage: string;
    status: "queued" | "running" | "succeeded" | "failed" | "cancelled";
    attempts: int32;
    queued_at: utcDateTime;

    /** The last status change of a job in a final state. */
    finished_at?: utcDateTime;

    /** From queued to finished, queue wait included. */
    elapsed_ms?: int64;

    error?: DevProcessingFailure;
    processors: DevDossierProcessor[];
  }

  model DevDossierTable {
    sheet?: string;
    rows: int32;
    columns: int32;
    header_detected: boolean;
  }

  model DevDossierFactCounts {
    count: int32;
    confirmed: int32;
    candidate: int32;
    superseded: int32;
  }

  /** What processing produced from the current version. */
  model DevDossierOutputs {
    chunks: int32;
    modality?: string;
    pages?: int32;

    /** Present and true when text was recognized from images. */
    ocr?: true;

    audio_seconds?: float64;
    embedding_dimensions?: int32;

    /** `withheld`: a conversation with forget requests in effect, whose text-derived fields are not given. */
    summary: "present" | "absent" | "withheld";

    /** Headings in the outline, `not_recorded` for a version processed before outlines were kept, or `withheld`. */
    outline: int32 | "not_recorded" | "withheld";

    tables?: DevDossierTable[];

    /** The language of the head of the text, such as `en`. */
    language?: string;

    /** Facts distilled from this source that you can read. */
    facts: DevDossierFactCounts;
  }

  model DevDossierProcessing {
    knowledge_state: DevKnowledgeState;

    /** The latest 50 jobs of the current version, newest first. */
    jobs: DevDossierJob[];

    jobs_truncated?: true;
    outputs: DevDossierOutputs;
    distill_coverage?: DevDistillCoverage;
    memory?: DevMemoryProcessing;
  }

  /**
   * Dates the text itself states: the document's own date, then full dates in its head. Never the write time. While a
   * forget request is in effect, a date in a sentence it covers is not listed.
   */
  model DevDossierStatedDates {
    document_date?: string;
    in_text: string[];

    /** Characters of the head that were read. */
    scanned_chars: int32;
  }

  model DevDossierWithheld {
    withheld: true;
  }

  model DevDossierFactTimes {
    with_valid_from: int32;
    with_valid_to: int32;
    superseded: int32;
    earliest_valid_from?: utcDateTime;
    latest_valid_to?: utcDateTime;
  }

  model DevDossierTime {
    written_at?: utcDateTime;
    modified_at?: utcDateTime;
    occurred_at?: utcDateTime;
    stated: DevDossierStatedDates | DevDossierWithheld;
    facts: DevDossierFactTimes;
  }

  /**
   * Why another source is related. `same_bytes`: identical bytes. `copy_of` / `copied_to`: a copy. `supersedes` /
   * `superseded_by`: one replaced the other. `derived_from`: made from it. `attachment_of` / `has_attachment`: a
   * conversation's attachment. `same_session`: written in the same session. `shared_facts`: both state the same
   * statements.
   */
  union DevDossierRelationRule {
    "same_bytes",
    "copy_of",
    "copied_to",
    "supersedes",
    "superseded_by",
    "derived_from",
    "attachment_of",
    "has_attachment",
    "same_session",
    "shared_facts",
  }

  /** A related source you can read. Sources you cannot read are not listed and not counted. */
  model DevDossierRelation {
    rule: DevDossierRelationRule;
    entry_id: DevId;
    version_id: DevId;
    title: string;
    path?: string;
    url?: string;

    /** `shared_facts` only: statements both sources state. */
    shared_statements?: int32;
  }

  model DevDossierUsageGroup {
    principal_id?: DevId;
    key_id?: DevId;
    key_name?: string;
    client?: string;
    client_name?: string;
    count: int32;
    last_at: utcDateTime;
  }

  model DevDossierReads {
    total: int32;
    by: DevDossierUsageGroup[];
  }

  model DevDossierRetrievals {
    /** Searches, context packs and answers whose citations include this source. */
    total: int32;

    /** Retrieval traces read to count them: the most recent 5,000 in the window. */
    scanned: int32;

    scan_capped?: true;
    by: DevDossierUsageGroup[];
  }

  model DevDossierMemoryServed {
    count: int32;
    last_served_at?: utcDateTime;
  }

  model DevDossierUsage {
    window_days: int32;

    /** `all`: every caller's use (request-log readers). `own`: only yours (a narrowed key: only that key's). */
    scope: "all" | "own";

    reads: DevDossierReads;
    retrievals: DevDossierRetrievals;

    /** How often memories from this source were served, all time and all callers. `all` scope only. */
    memory_served?: DevDossierMemoryServed;
  }

  /**
   * Everything already recorded about one source: who stored each version, its metadata, how it was processed and what
   * came out, its dates, the sources related to it and why, and who used it. Fields are present only when recorded.
   */
  model DevSourceDossier {
    entry_id: DevId;
    space_id: DevId;

    /** The current version. */
    version_id: DevId;

    stored_by: DevDossierStoredBy;
    metadata: DevDossierMetadata;
    processing: DevDossierProcessing;
    time: DevDossierTime;

    /** Up to 20 per rule. */
    relations: DevDossierRelation[];

    relations_truncated?: true;
    usage: DevDossierUsage;
  }

  @tag("Knowledge")
  interface Knowledge {
    @get
    @route("/v2/spaces/{space_id}/knowledge")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:read")
    @extension("x-mirabase-feature", "knowledge-map")
    @doc("""
      The knowledge map of a Space: its sources (files and independent sources), document facts, tables with their
      columns, what needs attention, and `coverage`, how far fact extraction has got. Every count covers only what you
      can read, and is read when you ask: nothing is generated and no model is called. `map_id` is a digest of the map
      and its `ETag`: send it as `If-None-Match` to get 304 while the map is the same. On deployments that group sources
      into topics, `topics` lists them; a topic's name is system-generated unless `label_source` is `owner`, and is not
      a statement of any source. When the map does not fit in `budget_tokens`, tables, then topic descriptions, then
      folders, then topics, then kinds are left out, `truncated` is true and `next` says where to read the rest. The
      same map is the file `/.mirabase/knowledge/INDEX.md` as Markdown. Task records (files at
      `.mirabase/tasks/<yyyy-mm>/task_<id>.md` written as records, so excluded from memory) are system files and never
      part of the map, its items or its topics; any other file in such a directory is an ordinary source. A console
      session may read the map; it counts against the plan's read rate and takes a retrieval slot, like a search. Only
      on deployments with the knowledge layer enabled; elsewhere 404. Needs `knowledge:read` and a Space you can see.
      """)
    @summary("Read a Space's knowledge map")
    map(
      @path space_id: DevSpaceRef,

      /** `compact` (default) lists 10 tables and 5 folders; `full` lists 50 and 20. */
      @query view?: "compact" | "full",

      /** Token budget of the response, 1 to 4,000. Default 800. */
      @query
      @minValue(1)
      @maxValue(4000)
      budget_tokens?: int32,

      /** The `map_id` of a map you hold, in quotes. */
      @header("If-None-Match") ifNoneMatch?: string,
      ...DevRequestHeaders,
    ):
      | { @statusCode _: 200; ...DevRateLimitHeaders; @header("ETag") etag: string; @body body: DevKnowledgeMap; }
      | { @statusCode _: 304; @header("ETag") etag: string; }
      | DevReadErrors;

    @get
    @route("/v2/spaces/{space_id}/knowledge/items")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:read")
    @extension("x-mirabase-feature", "knowledge-map")
    @doc("""
      Knowledge items of a Space. `type=fact` (default) lists document facts, each one statement merged across the files
      that state it, with how many files and independent sources state it, a quote and its dates; `table` lists tables;
      `attention` lists documents that need attention (`attention:<kind>` one kind). `q` matches words literally;
      `figures=true` keeps facts that carry a number; `topic` keeps the facts of one topic of the map and adds each
      fact's readable source `files` (an unknown topic, or one with no fact you can read, lists none). Items are paged with `cursor`, and whole items are left out to
      stay within `budget_tokens` (`truncated`). With `query` the items are found by meaning instead: this runs one
      search (`POST /v2/retrieval/search`: the same retrieval slot, limits and trace, and it is charged as a search),
      maps each hit to the facts it carries, its table, or else the passage itself (`type: "passage"`), and returns
      them in retrieval order, not paged. `query` with `q`, `topic`, `cursor`, `sort` or `type=attention` is 422
      `validation_error`; a `cursor` from another query is 422. A console session may list items but not use `query`
      (403 `api_key_required`); its lists count against the plan's read rate. Only on deployments with the knowledge layer enabled; elsewhere 404. Needs
      `knowledge:read` and a Space you can see.
      """)
    @summary("List knowledge items")
    items(
      @path space_id: DevSpaceRef,

      /** `fact` (default), `table`, `attention`, or `attention:failed|duplicate|superseded|not_extracted`. */
      @query type?: string,

      /** Words the item contains, 1 to 200 characters, matched literally. */
      @query
      @minLength(1)
      @maxLength(200)
      q?: string,

      /** Find items by meaning, 1 to 2,000 characters. Counts as a search. */
      @query
      @minLength(1)
      @maxLength(2000)
      query?: string,

      /** `true` keeps facts that carry a number. Facts only. */
      @query figures?: boolean,

      /** Keep facts of this kind, such as `fact`. Facts only. */
      @query
      @minLength(1)
      @maxLength(40)
      kind?: string,

      /** Facts of this topic only (`kt_…`, from the map). Facts only. */
      @query
      @pattern("^kt_[A-Za-z0-9_-]{1,64}$")
      topic?: string,

      /** `sources` (default): facts stated by more independent sources first. `recent`: newest first. */
      @query sort?: "sources" | "recent",

      @query cursor?: DevCursor,

      /** Items per page, 1 to 50. Default 5. */
      @query
      @minValue(1)
      @maxValue(50)
      limit?: int32,

      /** Token budget of `data`, 1 to 8,000. Default 2,000. At least one item is always returned. */
      @query
      @minValue(1)
      @maxValue(8000)
      budget_tokens?: int32,

      ...DevBillableReadHeaders,
    ): { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevKnowledgeItemPage; } | DevRetrievalErrors;

    @get
    @route("/v2/knowledge/items/{item_id}")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:read")
    @extension("x-mirabase-feature", "knowledge-map")
    @doc("""
      One knowledge item by id. A fact with `view=evidence` lists every quote behind it: the file, the version,
      `char_start` and `char_end` (code points, usable as `offset` with `view=text`), and up to `window` characters
      around the quote; quotes that do not fit in `budget_tokens` are left out (`truncated`). The text around a quote is
      masked by forget requests in effect, as search masks a passage: a sentence a user asked to forget is replaced by a
      placeholder, and a sentence cut off at the edge of the text read is left out while a request is in effect.
      `view=evidence` takes a retrieval slot, like a search (429 `rate_limited` with `limit: "concurrency"` when none
      frees up). A console session may read an item, which counts against the plan's read rate; its evidence has the
      quotes and their places but no text around them (`window` is 0, and the window fields are absent). A table lists
      its column types when it can be aggregated; reading a table item takes a retrieval slot, like the aggregate. An attention item is the
      document's current state. `view` and `window` apply to facts only (422 `validation_error` otherwise). An item you
      cannot read, or one that no longer exists or needs attention, is 404 `not_found`. Only on deployments with the
      knowledge layer enabled; elsewhere 404. Needs `knowledge:read`.
      """)
    @summary("Read a knowledge item")
    get(
      /** A knowledge item id: `fact:…`, `table:…` or `attention:…`. Percent-encode it in the path. */
      @path item_id: string,

      /** `summary` (default) or `evidence`. Facts only. */
      @query view?: "summary" | "evidence",

      /** Characters of text around each quote, 0 to 1,000. Default 300. Facts only. */
      @query
      @minValue(0)
      @maxValue(1000)
      window?: int32,

      /** Token budget of the response, 1 to 8,000. Default 2,000. */
      @query
      @minValue(1)
      @maxValue(8000)
      budget_tokens?: int32,

      ...DevRequestHeaders,
    ): { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevKnowledgeItemDetail; } | DevReadErrors;

    @get
    @route("/v2/spaces/{space_id}/knowledge/entities")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:read")
    @extension("x-mirabase-feature", "knowledge-map")
    @doc("""
      The entities the facts of a Space name, such as people, places and products: each with how many of your facts
      name it and when their evidence was first and last observed. Built from the facts distillation already wrote; no
      model is called. An entity is listed only when you can read at least one of its facts, and its counts and dates
      cover only those. Paged with `cursor`; a `cursor` from another list is 422 `validation_error`. A console session
      may list entities; it takes a retrieval slot, like the map. Only on deployments with the knowledge layer enabled;
      elsewhere 404. Needs `knowledge:read` and a Space you can see.
      """)
    @summary("List knowledge entities")
    entities(
      @path space_id: DevSpaceRef,
      @query cursor?: DevCursor,

      /** Entities per page, 1 to 100. Default 20. */
      @query
      @minValue(1)
      @maxValue(100)
      limit?: int32,

      ...DevRequestHeaders,
    ): { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevKnowledgeEntityPage; } | DevReadErrors;

    @get
    @route("/v2/knowledge/entities/{entity_id}")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:read")
    @extension("x-mirabase-feature", "knowledge-map")
    @doc("""
      One entity with the facts you can read that name it, each with its quote and source. With `space_id`, only facts
      of that Space. An entity none of whose facts you can read is 404 `not_found`, the same as one that does not exist.
      Facts are paged with `cursor`. A console session may read an entity. Only on deployments with the knowledge layer
      enabled; elsewhere 404. Needs `knowledge:read`.
      """)
    @summary("Read a knowledge entity")
    entity(
      /** Starts with `ent_`. */
      @path entity_id: DevId,

      /** Only facts of this Space. */
      @query space_id?: DevId,

      @query cursor?: DevCursor,

      /** Facts per page, 1 to 100. Default 20. */
      @query
      @minValue(1)
      @maxValue(100)
      limit?: int32,

      ...DevRequestHeaders,
    ): { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevKnowledgeEntityDetail; } | DevReadErrors;

    @post
    @route("/v2/spaces/{space_id}/knowledge/tables/{entry_id}/aggregate")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:read")
    @extension("x-mirabase-feature", "knowledge-map")
    @doc("""
      Computes a sum, count, average, maximum or minimum over a whole table of a document in this Space, with the
      operation, column and conditions given explicitly: the same exact arithmetic as the computed tables of context
      packs, over every data row, without a model. The result names the rows matched and the conditions used. A table
      or request that cannot be computed exactly is 422 `table_not_computable` with the reason; an unknown column is
      422 `validation_error`. It changes nothing, but takes a retrieval slot, like a search (429 `rate_limited` with
      `limit: "concurrency"` when none frees up). Only on deployments with the knowledge layer enabled; elsewhere 404.
      Needs `knowledge:read` and a Space you can see.
      """)
    @summary("Aggregate a table")
    aggregate(
      @path space_id: DevSpaceRef,
      @path entry_id: DevId,
      @body body: DevKnowledgeAggregateRequest,
      ...DevRequestHeaders,
    ): { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevKnowledgeAggregateResult; } | DevReadErrors | DevTableNotComputableError;
  }

  @tag("Knowledge")
  interface Dossiers {
    @get
    @route("/v2/entries/{entry_id}/dossier")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:read")
    @extension("x-mirabase-feature", "knowledge-map")
    @doc("""
      Everything already recorded about one source: who stored each version, its metadata, how it was processed and
      what came out, its dates (what the text states, never the write time), the sources related to it and the rule
      that relates them, and how it was used in the last `days`. Nothing is computed by a model; a source you cannot
      read is never named or counted. Who did what is given for every caller only to callers that may read the request
      log (a `tenant_admin` key with `knowledge:manage` and no narrowing, or the console session of the Owner or an
      Admin); others see their own. While a forget request is in effect, dates and the language are read from the text
      with the sentences it covers masked. A console session may read a dossier by id (not by path); it counts against
      the plan's read rate and takes a retrieval slot. `branch` is 422 `validation_error`: a branch has no processed
      content. A key with a
      `metadata_scope` gets 403 `scoped_key_route_unavailable`. Returns 404 `not_found` if the Entry does not exist or
      you cannot see it. Only on deployments with the knowledge layer enabled; elsewhere 404. Needs `knowledge:read`.
      """)
    @summary("Read a source dossier")
    entry(
      @path entry_id: DevId,

      /** The usage window in days, 1 to 90. Default 30. */
      @query
      @minValue(1)
      @maxValue(90)
      days?: int32,

      ...DevRequestHeaders,
    ): { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevSourceDossier; } | DevReadErrors;

    @get
    @route("/v2/spaces/{space_id}/files/dossier")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:read")
    @extension("x-mirabase-feature", "knowledge-map")
    @doc("""
      `GET /v2/entries/{entry_id}/dossier` for the file at `path`, resolved as `GET files` resolves it. Main only:
      `branch` is 422 `validation_error`. A key with a `metadata_scope` gets 403 `scoped_key_route_unavailable`. Only on
      deployments with the knowledge layer enabled; elsewhere 404. Needs `knowledge:read`.
      """)
    @summary("Read a file's dossier")
    file(
      @path space_id: DevSpaceRef,
      @query path: DevPath,

      /** The usage window in days, 1 to 90. Default 30. */
      @query
      @minValue(1)
      @maxValue(90)
      days?: int32,

      ...DevRequestHeaders,
    ): { @statusCode _: 200; ...DevRateLimitHeaders; @body body: DevSourceDossier; } | DevReadErrors;
  }
}
