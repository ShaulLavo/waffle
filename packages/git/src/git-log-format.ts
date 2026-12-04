import * as git from "#isomorphic-git";
import { abbrevSetting, abbreviator, type AbbrevLength } from "./git-abbrev";
import { GitFailure, type GitContext } from "./git-context";

/** A `--format` layout: literal byte runs and the placeholders `%H`, `%h` and `%s`. */
export interface LogFormat {
  readonly parts: readonly (string | Placeholder)[];
  /** `tformat:` ends every entry with a newline; `format:` puts one between entries. */
  readonly terminator: boolean;
}

interface Placeholder {
  readonly key: "H" | "h" | "s";
}

/**
 * The layout the last of `--oneline`, `--format` and `--pretty` names, as native's option parser
 * keeps the last one: `medium`, or format text. `--oneline` is `tformat:%h %s`.
 */
export function logFormat(args: readonly string[]): LogFormat | "medium" {
  const spec = lastLayout(args);
  if (spec === undefined || spec === "medium") return "medium";
  const terminator = !spec.startsWith("format:");
  const text = spec.replace(/^t?format:/u, "");
  // Bare text names a format unless it is empty or holds a `%`; only `medium` is supported.
  const named = text === spec && text !== "" && !text.includes("%");
  if (named || !SUPPORTED_FORMAT.test(text)) throw new GitFailure("unsupported log format", 129);
  return { parts: formatParts(text), terminator };
}

function lastLayout(args: readonly string[]) {
  let layout: string | undefined;
  for (let index = 0; index < args.length && args[index] !== "--"; index++) {
    const arg = args[index]!;
    if (arg === "--oneline") layout = "tformat:%h %s";
    else if (arg === "--format" || arg === "--pretty") layout = args[++index];
    else if (arg.startsWith("--format=") || arg.startsWith("--pretty=")) layout = arg.slice(9);
    else if (arg === "-n" || arg === "--max-count") index++;
  }
  return layout;
}

/** A format whose every `%` starts a supported placeholder; any other is refused. */
const SUPPORTED_FORMAT = /^(?:[^%]|%[Hhsn%])*$/su;
const PLACEHOLDER = /%([Hhsn%])/gu;

function formatParts(text: string) {
  const parts: (string | Placeholder)[] = [];
  let literal = "";
  let at = 0;
  for (const match of text.matchAll(PLACEHOLDER)) {
    literal += text.slice(at, match.index);
    at = match.index + 2;
    const key = match[1]!;
    if (key === "n" || key === "%") literal += key === "n" ? "\n" : "%";
    else {
      parts.push(literal, { key: key as Placeholder["key"] });
      literal = "";
    }
  }
  parts.push(literal + text.slice(at));
  return parts;
}

const encoder = new TextEncoder();

/**
 * The entries `format` gives for `commits`, as bytes. `%h` abbreviates with `core.abbrev`
 * through one lookup per command, made only when the format uses it. `%s` is the subject's own
 * bytes, re-encoded to UTF-8 only when the commit names another encoding, as native
 * `repo_logmsg_reencode` does.
 */
export async function renderLog(
  context: GitContext,
  commits: readonly { readonly oid: string }[],
  format: LogFormat,
) {
  const keys = new Set(format.parts.map((part) => (typeof part === "string" ? "" : part.key)));
  const abbreviate = keys.has("h") ? abbreviator(context) : undefined;
  const minimum: AbbrevLength = abbreviate ? await abbrevSetting(context) : 40;
  if (keys.has("s")) await requireUtf8Output(context);
  const entries: Uint8Array[] = [];
  for (const { oid } of commits) {
    const values = {
      H: () => encoder.encode(oid),
      h: async () => encoder.encode(await abbreviate!(oid, minimum)),
      s: async () => subject(await message(context, oid)),
    };
    const chunks = await Promise.all(
      format.parts.map((part) =>
        typeof part === "string" ? encoder.encode(part) : values[part.key](),
      ),
    );
    entries.push(concat(chunks));
  }
  if (!format.terminator) return joinBytes(entries, encoder.encode("\n"));
  // Native ends each entry with a newline only when the format can print something.
  const empty = format.parts.length === 1 && format.parts[0] === "";
  if (empty) return new Uint8Array();
  return concat(entries.flatMap((entry) => [entry, encoder.encode("\n")]));
}

/**
 * Native re-encodes log output to `i18n.logOutputEncoding`, else `i18n.commitEncoding`, else
 * UTF-8. Waffle writes UTF-8 only, and refuses another output encoding.
 */
async function requireUtf8Output(context: GitContext) {
  const configured =
    (await git.getConfig({ ...context, path: "i18n.logOutputEncoding" })) ??
    (await git.getConfig({ ...context, path: "i18n.commitEncoding" }));
  if (configured === undefined || isUtf8(String(configured))) return;
  throw new GitFailure("Waffle writes log output only in UTF-8", 129);
}

/** Native `is_encoding_utf8`. */
function isUtf8(name: string) {
  return /^utf-?8$/iu.test(name);
}

/**
 * A commit's message bytes, in UTF-8 when its `encoding` header names an encoding the message
 * decodes from; otherwise its own bytes, as native keeps them when `iconv` fails.
 */
async function message(context: GitContext, oid: string) {
  const { object } = await git.readObject({ ...context, oid, format: "content" });
  const bytes = object as Uint8Array;
  const end = indexOfBlankLine(bytes);
  if (end < 0) return new Uint8Array();
  const body = bytes.subarray(end + 2);
  const encoding = headerValue(bytes.subarray(0, end + 1), "encoding");
  if (encoding === undefined || isUtf8(encoding)) return body;
  return reencode(body, encoding) ?? body;
}

function indexOfBlankLine(bytes: Uint8Array) {
  for (let at = bytes.indexOf(10); at >= 0 && at + 1 < bytes.length; at = bytes.indexOf(10, at + 1))
    if (bytes[at + 1] === 10) return at;
  return -1;
}

/** The value of the first header line named `name`, read as Latin-1 so no byte is lost. */
function headerValue(header: Uint8Array, name: string) {
  const text = latin1(header);
  const line = text.split("\n").find((entry) => entry.startsWith(`${name} `));
  return line?.slice(name.length + 1);
}

/** Labels `iconv` reads as ISO-8859-1, which WHATWG `TextDecoder` reads as Windows-1252. */
const LATIN1 = /^(?:iso[-_]?8859-1|latin-?1|l1)$/iu;

function reencode(bytes: Uint8Array, encoding: string) {
  if (LATIN1.test(encoding)) return encoder.encode(latin1(bytes));
  try {
    return encoder.encode(new TextDecoder(encoding, { fatal: true }).decode(bytes));
  } catch {
    return undefined;
  }
}

function latin1(bytes: Uint8Array) {
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return text;
}

/** Git's `isspace`: space, tab, LF and CR. */
function isSpace(byte: number) {
  return byte === 32 || byte === 9 || byte === 10 || byte === 13;
}

/**
 * Native `format_subject` after `skip_blank_lines`: the lines up to the next blank line, each
 * without trailing whitespace, joined by a space, as bytes.
 */
function subject(message: Uint8Array) {
  const lines: Uint8Array[] = [];
  for (let start = 0; start < message.length; ) {
    const newline = message.indexOf(10, start);
    const end = newline < 0 ? message.length : newline;
    const line = trimEnd(message.subarray(start, end));
    start = end + 1;
    if (line.length > 0) lines.push(line);
    else if (lines.length > 0) break;
  }
  return joinBytes(lines, encoder.encode(" "));
}

function trimEnd(line: Uint8Array) {
  let end = line.length;
  while (end > 0 && isSpace(line[end - 1]!)) end--;
  return line.subarray(0, end);
}

function joinBytes(parts: readonly Uint8Array[], separator: Uint8Array) {
  return concat(parts.flatMap((part, index) => (index === 0 ? [part] : [separator, part])));
}

function concat(parts: readonly Uint8Array[]) {
  const bytes = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let at = 0;
  for (const part of parts) {
    bytes.set(part, at);
    at += part.length;
  }
  return bytes;
}
