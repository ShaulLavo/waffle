/**
 * The causes and aggregate members under an error, one line each and indented by depth. A
 * browser console's text form of an Error shows only its own name and message, so a report that
 * must survive as text (test logs, CI) appends these lines. Returns "" when there are none.
 *
 * Causes come from host adapters and guests, so the listing is bounded (entries, depth and text
 * per entry, with a count of what was left out), never throws on values it cannot read, and
 * redacts URL credentials, queries and fragments, which can carry signed tokens. Redaction runs on
 * the whole text before it is cut, so a cut never hides part of a URL from it.
 */
export function describeErrorCauses(error: unknown): string {
  const listing: Listing = { lines: [], seen: new Set(), omitted: 0 };
  appendCauses(error, 1, listing);
  if (listing.omitted)
    listing.lines.push(`  ... at least ${listing.omitted} more causes or members not shown`);
  return listing.lines.join("\n");
}

/**
 * `console.error(heading, error)` in one call. Without causes, when the error's own text carries
 * no URL secrets (or if causes cannot be listed), it is that plain call. When a leaf error carries
 * URL secrets it is one redacted line; with causes it is one string: `${heading} ${name}: ${message}`,
 * then a line per cause. A console's text form of the plain call differs by engine: Chromium and
 * WebKit give that same first line (Chromium follows it with the stack), and Firefox gives only
 * `${heading} Error`. So the first line is unchanged in Chromium and WebKit, and in Firefox it
 * names the error.
 */
export function reportWithCauses(heading: string, error: unknown): void {
  let report: string | undefined;
  try {
    const causes = describeErrorCauses(error);
    const headline = rawText(error);
    const redacted = redactUrls(headline);
    if (causes) report = `${heading} ${bounded(redacted)}\n${causes}`;
    else if (redacted !== headline) report = `${heading} ${bounded(redacted)}`;
  } catch {
    report = undefined;
  }
  if (report === undefined) console.error(heading, error);
  else console.error(report);
}

/** One value as a single redacted, then bounded, line of text. Never throws. */
function describeErrorValue(value: unknown): string {
  return bounded(redactUrls(rawText(value)));
}

const MAX_DEPTH = 8;
const MAX_ENTRIES = 32;
const MAX_TEXT = 512;

type Listing = { lines: string[]; seen: Set<unknown>; omitted: number };

function appendCauses(error: unknown, depth: number, listing: Listing): void {
  if (!isError(error) || listing.seen.has(error)) return;
  listing.seen.add(error);
  const indent = "  ".repeat(depth);
  if (read(() => error instanceof AggregateError) === true)
    appendMembers(
      read(() => (error as AggregateError).errors),
      `${indent}- `,
      depth,
      listing,
    );
  const cause = read(() => error.cause);
  if (cause !== undefined) appendEntry(cause, `${indent}caused by `, depth, listing);
}

/** Each member is read on its own, so one that cannot be read is shown as such and the rest still are. */
function appendMembers(members: unknown, prefix: string, depth: number, listing: Listing): void {
  const length = read(() => (Array.isArray(members) ? members.length : 0));
  if (typeof length !== "number") return;
  if (depth > MAX_DEPTH) {
    listing.omitted += length;
    return;
  }
  for (let index = 0; index < length; index++) {
    if (listing.lines.length >= MAX_ENTRIES) {
      listing.omitted += length - index;
      return;
    }
    const member = readMember(members as readonly unknown[], index);
    appendEntry(member, prefix, depth, listing);
  }
}

const UNREADABLE: unique symbol = Symbol("unreadable");

function readMember(members: readonly unknown[], index: number): unknown {
  try {
    return members[index];
  } catch {
    return UNREADABLE;
  }
}

/** `instanceof Error`, false for a value whose prototype cannot be read, such as a revoked proxy. */
function isError(value: unknown): value is Error {
  return read(() => value instanceof Error) === true;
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
  if (value === UNREADABLE) return "<unreadable>";
  if (typeof value === "string") return value;
  if (isError(value)) return errorHeadline(value);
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

/** `//` and userinfo up to its last `@`, in absolute and protocol-relative URLs. */
const USERINFO = /(\/\/)[^\s/?#]*@/g;

/** A plain numeric reference such as `#3` or `#3,` is kept; any other `#...` fragment is redacted. */
const NUMERIC_TAG = /^[(["']*#\d+[.,;:!?)\]"']*$/;

/**
 * Keeps a URL's scheme, host and path; credentials, query and fragment become placeholders. Works
 * one whitespace-separated token at a time, in linear time, on absolute, protocol-relative and
 * relative URLs. A standalone numeric tag (like `#3` or `#3,`) stays untouched.
 */
function redactUrls(text: string): string {
  return text.replace(/\S+/g, redactToken);
}

function redactToken(token: string): string {
  const named = token.replace(USERINFO, "$1[redacted]@");
  if (NUMERIC_TAG.test(named)) return named;
  const hash = named.indexOf("#");
  const path = hash < 0 ? named : named.slice(0, hash);
  const query = path.indexOf("?");
  const kept = query >= 0 && query < path.length - 1 ? `${path.slice(0, query)}?[redacted]` : path;
  if (hash < 0 || hash === named.length - 1) return kept + named.slice(path.length);
  return `${kept}#[redacted]`;
}
