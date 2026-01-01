/**
 * Date-times the SDK sends always carry seconds. The API reads RFC 3339, which requires them, and refuses
 * `2026-11-22T10:00Z` with 422; a person or a model writing a time often leaves them out.
 *
 * Only the request fields the specification declares as date-times are touched (`INSTANT_FIELDS`, checked against the
 * spec by a test), wherever they sit in a body or a query, and never inside `metadata`, which is the caller's own data.
 * A `Date` becomes `toISOString()`; a string with hours and minutes but no seconds gets `:00`; anything else is sent as
 * it is, so the service still reports a malformed value.
 */
export const INSTANT_FIELDS: ReadonlySet<string> = new Set([
  "as_of",
  "ended_at",
  "expires_at",
  "occurred_at",
  "occurred_from",
  "occurred_to",
  "reference_time",
  "since",
  "started_at",
  "timestamp",
  "until",
  "valid_to",
]);

const WITHOUT_SECONDS = /^(\d{4}-\d{2}-\d{2})[Tt ](\d{2}:\d{2})([Zz]|[+-]\d{2}:?\d{2})$/u;

/** `2026-11-22T10:00Z` → `2026-11-22T10:00:00Z`; `+0800` → `+08:00`. Other strings unchanged. */
export function fullInstant(value: string): string {
  const match = WITHOUT_SECONDS.exec(value);
  if (match === null) return value;
  const [, date, time, zone = ""] = match;
  const offset = zone === "z" || zone === "Z" ? "Z" : zone.includes(":") ? zone : `${zone.slice(0, 3)}:${zone.slice(3)}`;
  return `${date}T${time}:00${offset}`;
}

function instant(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  return typeof value === "string" ? fullInstant(value) : value;
}

/** A copy of a JSON body with its date-time fields in full; the caller's object is not changed. */
export function withFullInstants(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withFullInstants);
  if (value === null || typeof value !== "object" || value instanceof Date) return value;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (key === "metadata") out[key] = item;
    else if (INSTANT_FIELDS.has(key) && (typeof item === "string" || item instanceof Date)) out[key] = instant(item);
    else out[key] = withFullInstants(item);
  }
  return out;
}

/** A query value: a date-time field in full, anything else as given. */
export function queryValue(name: string, value: unknown): string {
  return INSTANT_FIELDS.has(name) ? String(instant(value)) : String(value);
}
