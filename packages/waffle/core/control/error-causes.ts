/**
 * The causes and aggregate members under an error, one line each and indented by depth. A
 * browser console's text form of an Error shows only its own name and message, so a report that
 * must survive as text (test logs, CI) appends these lines. Returns "" when there are none.
 *
 * Causes come from host adapters and guests, so the listing is bounded (entries, depth and text
 * per entry, with a count of what was left out), never throws on values without a string form,
 * and redacts URL credentials, queries and fragments, which can carry signed tokens.
 */
export function describeErrorCauses(error: unknown): string {
  const listing: Listing = { lines: [], seen: new Set(), omitted: 0 };
  appendCauses(error, 1, listing);
  if (listing.omitted)
    listing.lines.push(`  ... at least ${listing.omitted} more causes or members not shown`);
  return listing.lines.join("\n");
}

/**
 * `console.error(heading, error)` in one call. With causes it is one string, so the first line reads
 * as before in every engine and the causes follow on their own lines. If the listing cannot be
 * built, the plain report still goes out.
 */
export function reportWithCauses(heading: string, error: unknown): void {
  let report: string | undefined;
  try {
    const causes = describeErrorCauses(error);
    if (causes) report = `${heading} ${describeErrorValue(error)}\n${causes}`;
  } catch {
    report = undefined;
  }
  if (report === undefined) console.error(heading, error);
  else console.error(report);
}

/** One value as a single bounded, redacted line of text. Never throws. */
function describeErrorValue(value: unknown): string {
  return redactUrls(bounded(rawText(value)));
}

const MAX_DEPTH = 8;
const MAX_ENTRIES = 32;
const MAX_TEXT = 512;

type Listing = { lines: string[]; seen: Set<unknown>; omitted: number };

function appendCauses(error: unknown, depth: number, listing: Listing): void {
  if (!(error instanceof Error) || listing.seen.has(error)) return;
  listing.seen.add(error);
  const indent = "  ".repeat(depth);
  const members = error instanceof AggregateError ? read(() => error.errors) : undefined;
  if (Array.isArray(members)) appendMembers(members, `${indent}- `, depth, listing);
  const cause = read(() => error.cause);
  if (cause !== undefined) appendEntry(cause, `${indent}caused by `, depth, listing);
}

function appendMembers(
  members: readonly unknown[],
  prefix: string,
  depth: number,
  listing: Listing,
): void {
  for (const [index, member] of members.entries()) {
    if (listing.lines.length >= MAX_ENTRIES) {
      listing.omitted += members.length - index;
      return;
    }
    appendEntry(member, prefix, depth, listing);
  }
}

function appendEntry(error: unknown, prefix: string, depth: number, listing: Listing): void {
  if (listing.lines.length >= MAX_ENTRIES || depth > MAX_DEPTH) {
    listing.omitted++;
    return;
  }
  listing.lines.push(`${prefix}${describeErrorValue(error)}`);
  appendCauses(error, depth + 1, listing);
}

function rawText(value: unknown): string {
  if (typeof value === "string") return value;
  if (value instanceof Error) return errorHeadline(value);
  try {
    return String(value);
  } catch {
    return `[${typeof value} without a string form]`;
  }
}

/** Error.prototype.toString's shape, read without running a throwing getter or toString. */
function errorHeadline(error: Error): string {
  const name = textOf(read(() => error.name)) || "Error";
  const message = textOf(read(() => error.message));
  return message ? `${name}: ${message}` : name;
}

function textOf(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function read(get: () => unknown): unknown {
  try {
    return get();
  } catch {
    return undefined;
  }
}

function bounded(text: string): string {
  if (text.length <= MAX_TEXT) return text;
  return `${text.slice(0, MAX_TEXT)}... (${text.length - MAX_TEXT} more characters)`;
}

const URL_PATTERN = /\b([a-z][a-z0-9+.-]*:\/\/)([^\s/?#@]*@)?([^\s?#]*)(\?[^\s#]*)?(#\S*)?/gi;

/** Keeps a URL's scheme, host and path; credentials, query and fragment become placeholders. */
function redactUrls(text: string): string {
  return text.replace(
    URL_PATTERN,
    (_match, scheme: string, userinfo?: string, rest = "", query?: string, fragment?: string) =>
      `${scheme}${userinfo ? "[redacted]@" : ""}${rest}${query ? "?[redacted]" : ""}${fragment ? "#[redacted]" : ""}`,
  );
}
