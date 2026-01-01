import "@typespec/http";
import "@typespec/openapi";
import "@typespec/openapi3";
import "./common.tsp";

using TypeSpec.Http;
using TypeSpec.OpenAPI;

namespace MirabaseDev {
  /**
   * The sections of a profile, in the order they are returned. `identity`: who the person is, and the current values
   * of their single-valued attributes. `preferences`. `goals`: commitments and planned tasks. `ways_of_working`:
   * workflows and lessons. `relationships`: attributes of the person that name another person.
   */
  union DevProfileSectionName {
    "identity",
    "preferences",
    "goals",
    "ways_of_working",
    "relationships",
  }

  /** The value a profile line replaced. */
  model DevProfileReplacedValue {
    id: DevId;
    text: string;
  }

  /** One line of a profile. It is a memory: `id` works on every `/v2/memories/{memory_id}` endpoint. */
  model DevProfileItem {
    /** The memory. Correct it, forget it or review it with the memory endpoints; read its sources at `/provenance`. */
    id: DevId;

    text: string;

    /** The memory's kind, such as `preference` or `profile`. */
    kind: string;

    /** `stated`: distilled from the source's own words. `written`: a memory a person or an Agent wrote directly. */
    basis: "stated" | "written";

    /** `candidate` only with `include=candidates`: distilled and not reviewed yet. */
    status: "confirmed" | "candidate";

    /** The attribute this line is the current value of, such as `lives_in`. */
    attribute?: string;

    valid_from?: utcDateTime;

    /** The value this one replaced, when you can read it. Replaced values are not lines of their own. */
    replaces?: DevProfileReplacedValue;

    /** How many source Entries you can read state this line. */
    @minValue(1)
    sources: int32;

    /** Present and true when the source was edited and the quote is gone; the next distillation settles the line. */
    stale?: true;
  }

  model DevProfileSection {
    name: DevProfileSectionName;
    title: string;

    /** Written memories first, then lines with more sources, then newer ones. */
    items: DevProfileItem[];
  }

  model DevProfile {
    space_id: DevId;
    scope: "project" | "agent";

    /** Changes when any line changes. Send it as `If-None-Match` to get 304 while the profile is the same. */
    etag: string;

    /** The latest change among the lines. Absent on an empty profile. */
    updated_at?: utcDateTime;

    /** Tokens of the profile as Markdown, the form meant for a prompt. */
    tokens: int32;

    /** Sections that have lines, in the fixed order. */
    sections: DevProfileSection[];

    /** True when lines were left out to stay within `max_tokens`. */
    truncated: boolean;
  }

  @tag("Memories")
  interface Profiles {
    @get
    @route("/v2/spaces/{space_id}/profile")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:read")
    @extension("x-mirabase-feature", "memory-profile")
    @doc("""
      The profile of a Space: its standing memories about the person, grouped into sections. Nothing is generated and
      no model is called: every line is one memory you can read, so a line changes when its memory does. Edit, trash,
      purge or forget a source and the next read differs, with a new `etag`. To change a line use the memory endpoints
      on its `id`. Only what holds now is listed: a value replaced by a newer one appears under `replaces`, and dormant
      memories are left out. Statements of a sensitive category are listed, unlike in `MEMORY.md`. The profile describes the one person a Space is
      about; a Space holding several people's conversations mixes them. With `Accept: text/markdown` the same lines
      come back as Markdown with a reference table of memory ids, the text of the file
      `/.mirabase/memory/PROFILE.md`. A console session may read the profile (not the file); it counts against the plan's
      read rate. Needs `knowledge:read` and a Space you can see; a key with a `metadata_scope` gets 403
      `scoped_key_route_unavailable`. Only on deployments with memory profiles enabled; elsewhere 404.
      """)
    @summary("Read a Space's profile")
    read(
      @path space_id: DevSpaceRef,

      /**
       * `project` (default), or `agent` for Agents' private memories you can read: an Agent reads its own, the Space
       * owner every Agent's.
       */
      @query scope?: "project" | "agent",

      /** Keep these sections: one or more of `DevProfileSectionName`, comma-separated. Default: all. */
      @query sections?: string,

      /** Token budget of the Markdown form, 1 to 2000. Default 600. Lines that do not fit are left out whole. */
      @query
      @minValue(1)
      @maxValue(2000)
      max_tokens?: int32,

      /** `candidates` also lists distilled memories nobody reviewed yet. */
      @query include?: "candidates",

      /** The `etag` of a profile you hold. */
      @header("If-None-Match") ifNoneMatch?: string,
      ...DevRequestHeaders,
    ):
      | { @statusCode _: 200; ...DevRateLimitHeaders; @header("ETag") etag: string; @body body: DevProfile; }
      | { @statusCode _: 304; @header("ETag") etag: string; }
      | DevReadErrors;
  }
}
