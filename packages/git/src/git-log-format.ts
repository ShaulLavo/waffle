import { abbrevSetting, abbrevValue, abbreviator } from "./git-abbrev";
import { configBool, GitFailure, type GitContext } from "./git-context";
import { badConfigVariable, configKey, configLines, type ConfigLine } from "./git-refs";

/**
 * A compiled `--format` layout: literal bytes and the placeholders `%H`, `%h` and `%s`, encoded
 * once for the whole log.
 */
export interface LogFormat {
  readonly kind: "format";
  readonly parts: readonly (Uint8Array | Key)[];
  readonly keys: ReadonlySet<Key>;
  /** `tformat:` ends every entry with a newline; `format:` puts one between entries. */
  readonly terminator: boolean;
  /**
   * Built-in `oneline` is native `pretty_print_commit`: the message in the log output encoding,
   * raw when that is empty, and `pp_header`'s header scan. A user format is
   * `format_commit_message`: the message in UTF-8 and `parse_commit_header`'s scan.
   */
  readonly builtin: boolean;
}

/** Native's `medium` layout, with the commit's ID abbreviated when `abbrev_commit` is set. */
export interface MediumLayout {
  readonly kind: "medium";
  readonly abbrevCommit: boolean;
}

type Key = "H" | "h" | "s";

/** What one `--pretty` or `--format` value names, before Waffle decides it can render it. */
type Layout =
  | { readonly kind: "user"; readonly text: string; readonly terminator: boolean }
  | { readonly kind: "builtin"; readonly name: string };

/** A named format: one of native's built-in ones or a `pretty.<name>` alias. */
interface NamedFormat {
  readonly name: string;
  readonly layout: Layout | { readonly kind: "alias"; readonly target: string };
}

const MEDIUM: Layout = { kind: "builtin", name: "medium" };
const ONELINE: Layout = { kind: "builtin", name: "oneline" };

/** Native's built-in formats, in `setup_commit_formats` order (`pretty.c`, Git v2.56.0). */
const BUILTIN_FORMATS: readonly NamedFormat[] = [
  "raw",
  "medium",
  "short",
  "email",
  "mboxrd",
  "fuller",
  "full",
  "oneline",
]
  .map((name): NamedFormat => ({ name, layout: { kind: "builtin", name } }))
  .concat({
    name: "reference",
    layout: { kind: "user", text: "%C(auto)%h (%s, %ad)", terminator: true },
  });

/** The settings `git log` takes from the config; see `logConfig`. */
export interface LogConfig {
  readonly abbrevCommit: boolean;
  /** `i18n.logOutputEncoding`, else `i18n.commitEncoding`, else UTF-8. */
  readonly encoding: string;
}

/**
 * Native reads the config in one pass, in file order, before any option, so the first bad
 * assignment exits 128 even when a later one is valid: `core.abbrev` out of range even when
 * nothing abbreviates, `log.abbrevCommit` not a boolean, or either encoding without a value.
 */
export async function logConfig(context: GitContext): Promise<LogConfig> {
  let abbrevCommit = false;
  const encodings = new Map<string, string>();
  for (const entry of await configLines(context)) {
    const key = configKey(entry);
    if (key === "core.abbrev") await abbrevValue(context, entry);
    if (key === "log.abbrevcommit") abbrevCommit = configBool(key, String(entry.value));
    if (key === "i18n.logoutputencoding" || key === "i18n.commitencoding")
      encodings.set(key, await configString(context, key, entry));
  }
  const encoding =
    encodings.get("i18n.logoutputencoding") ?? encodings.get("i18n.commitencoding") ?? "UTF-8";
  return { abbrevCommit, encoding };
}

/** Native `git_config_string`, which refuses a key written without `=`. */
async function configString(context: GitContext, key: string, { value, line }: ConfigLine) {
  if (typeof value === "string") return value;
  return badConfigVariable(context, key, line, `missing value for '${key}'`);
}

/**
 * The layout `git log` prints with, as native's option parser reaches it: `log.abbrevCommit`
 * first, then each `--pretty=` and `--format=` value through `get_commit_format` in order, so an
 * invalid one exits 128 even when a later one is valid, and the last one wins. A bare `--pretty`
 * is the default layout, and a bare `--format` is not an option, reported after every layout
 * option has been read. `--oneline` looks up the
 * `oneline` format and abbreviates object IDs from then on, whatever layout follows. Waffle
 * renders `medium`, and formats made of `%H`, `%h`, `%s`, `%n` and `%%`; any other layout it
 * reaches is refused with exit 129.
 */
export async function logFormat(
  context: GitContext,
  args: readonly string[],
  config: LogConfig,
): Promise<LogFormat | MediumLayout> {
  let abbrevCommit = config.abbrevCommit;
  let layout = MEDIUM;
  let bare = false;
  let named: Promise<readonly NamedFormat[]> | undefined;
  const formats = () => (named ??= namedFormats(context));
  for (let index = 0; index < args.length && args[index] !== "--"; index++) {
    const arg = args[index]!;
    if (arg === "-n" || arg === "--max-count") index++;
    bare ||= arg === "--format";
    if (arg === "--pretty") layout = MEDIUM;
    if (arg === "--oneline") {
      layout = await commitFormat("oneline", formats);
      abbrevCommit = true;
    }
    if (arg.startsWith("--format=") || arg.startsWith("--pretty="))
      layout = await commitFormat(arg.slice(9), formats);
  }
  // Native reports an argument it does not know once every option has been read.
  if (bare) throw new GitFailure("unrecognized argument: --format", 128);
  return compile(layout, abbrevCommit);
}


/** Native `get_commit_format` for one value. */
async function commitFormat(value: string, formats: () => Promise<readonly NamedFormat[]>) {
  if (value.startsWith("format:")) return user(value.slice(7), false);
  if (value.startsWith("tformat:")) return user(value.slice(8), true);
  if (value === "" || value.includes("%")) return user(value, true);
  return findFormat(await formats(), value, value, 0);
}

function user(text: string, terminator: boolean): Layout {
  return { kind: "user", text, terminator };
}

/**
 * Native `find_commit_format_recursive`: the format whose name starts with `sought`, ignoring
 * ASCII case as `istarts_with` does, the name shortest in bytes winning and the earlier one on a
 * tie; an alias is followed, at most as many times as there are formats.
 */
function findFormat(
  formats: readonly NamedFormat[],
  sought: string,
  original: string,
  redirections: number,
): Layout {
  if (redirections >= formats.length)
    throw new GitFailure(
      `invalid --pretty format: '${original}' references an alias which points to itself`,
      128,
    );
  const prefix = asciiLower(sought);
  let found: NamedFormat | undefined;
  let foundLength = 0;
  for (const format of formats) {
    if (!asciiLower(format.name).startsWith(prefix)) continue;
    const length = encoder.encode(format.name).length;
    if (found && foundLength <= length) continue;
    found = format;
    foundLength = length;
  }
  if (!found) throw new GitFailure(`invalid --pretty format: ${original}`, 128);
  const { layout } = found;
  if (layout.kind !== "alias") return layout;
  return findFormat(formats, layout.target, original, redirections + 1);
}

/** Git's `tolower`, which changes only ASCII letters. */
function asciiLower(text: string) {
  return text.replace(/[A-Z]/gu, (letter) => letter.toLowerCase());
}

/**
 * The built-in formats, then each `pretty.<name>` in config order, as native
 * `git_pretty_formats_config` adds them: a name a built-in format has is ignored, a repeated
 * name keeps its place and takes the later value, and a value without `=` ends the command.
 * Native never clears `is_alias`, so a name once an alias stays one, naming its later text.
 */
async function namedFormats(context: GitContext): Promise<readonly NamedFormat[]> {
  const formats = BUILTIN_FORMATS.slice();
  for (const entry of await configLines(context)) {
    const name = prettyName(entry);
    if (name === undefined || BUILTIN_FORMATS.some((format) => format.name === name)) continue;
    const key = `pretty.${name}`;
    if (typeof entry.value !== "string")
      await badConfigVariable(context, key, entry.line, `missing value for '${key}'`);
    const at = formats.findIndex((existing) => existing.name === name);
    const alias = at >= 0 && formats[at]!.layout.kind === "alias";
    const format = { name, layout: aliasLayout(String(entry.value), alias) };
    if (at < 0) formats.push(format);
    else formats[at] = format;
  }
  return formats;
}

/** The name a `pretty.*` key gives, as native's canonical key spells it after `pretty.`. */
function prettyName({ section, subsection, name }: ConfigLine) {
  const lower = section?.toLowerCase();
  if (name === null || lower === undefined) return undefined;
  const variable = name.toLowerCase();
  if (typeof subsection === "string")
    return lower === "pretty" ? `${subsection}.${variable}` : undefined;
  if (lower === "pretty") return variable;
  return lower.startsWith("pretty.") ? `${lower.slice(7)}.${variable}` : undefined;
}

function aliasLayout(value: string, alias: boolean): NamedFormat["layout"] {
  const layout = configLayout(value);
  if (layout.kind === "user" && alias) return { kind: "alias", target: layout.text };
  return layout;
}

function configLayout(value: string): NamedFormat["layout"] {
  if (value.startsWith("format:")) return user(value.slice(7), false);
  if (value.startsWith("tformat:")) return user(value.slice(8), true);
  if (value.includes("%")) return user(value, true);
  return { kind: "alias", target: value };
}

/** A format whose every `%` starts a supported placeholder; any other is refused. */
const SUPPORTED_FORMAT = /^(?:[^%]|%[Hhsn%])*$/su;
const PLACEHOLDER = /%([Hhsn%])/gu;
const encoder = new TextEncoder();

/** The layout as Waffle renders it, or a refusal of one it cannot. */
function compile(layout: Layout, abbrevCommit: boolean): LogFormat | MediumLayout {
  if (layout.kind === "builtin" && layout.name === "medium")
    return { kind: "medium", abbrevCommit };
  if (layout.kind === "builtin" && layout.name === "oneline")
    return compileText(`${abbrevCommit ? "%h" : "%H"} %s`, true, true);
  if (layout.kind === "user" && SUPPORTED_FORMAT.test(layout.text))
    return compileText(layout.text, layout.terminator, false);
  throw new GitFailure("unsupported log format", 129);
}

function compileText(text: string, terminator: boolean, builtin: boolean): LogFormat {
  const parts: (Uint8Array | Key)[] = [];
  let literal = "";
  let at = 0;
  for (const match of text.matchAll(PLACEHOLDER)) {
    literal += text.slice(at, match.index);
    at = match.index + 2;
    const key = match[1]!;
    if (key === "n" || key === "%") {
      literal += key === "n" ? "\n" : "%";
      continue;
    }
    parts.push(encoder.encode(literal), key as Key);
    literal = "";
  }
  parts.push(encoder.encode(literal + text.slice(at)));
  const keys = new Set(parts.filter((part): part is Key => typeof part === "string"));
  return { kind: "format", parts, keys, terminator, builtin };
}

/** A commit as the walk read it, with its object's bytes (see `commitBytesHunks`). */
type WalkedCommit = { readonly oid: string };

/**
 * The entries `format` gives for `commits`, as bytes. Each placeholder is worked out once per
 * entry. `%h` abbreviates with `core.abbrev` through one lookup per command. `%s` comes from
 * the commit bytes the walk read, converted to `output` (see `logOutputEncoding`).
 */
export async function renderLog(
  context: GitContext,
  commits: readonly WalkedCommit[],
  format: LogFormat,
  output: string,
) {
  const abbreviate = format.keys.has("h") ? abbreviator(context) : undefined;
  const minimum = abbreviate ? await abbrevSetting(context) : 40;
  const entries: Uint8Array[] = [];
  for (const commit of commits) {
    const fields = {
      H: () => encoder.encode(commit.oid),
      h: async () => encoder.encode(await abbreviate!(commit.oid, minimum)),
      s: () => formatSubject(commit, format.builtin, output),
    };
    const values = new Map<Key, Uint8Array>();
    for (const key of format.keys) values.set(key, await fields[key]());
    const chunks = format.parts.map((part) =>
      typeof part === "string" ? values.get(part)! : part,
    );
    entries.push(concat(chunks));
  }
  if (!format.terminator) return joinBytes(entries, encoder.encode("\n"));
  // Native ends each entry with a newline only when the format can print something.
  const empty = format.parts.length === 1 && format.parts[0]!.length === 0;
  if (empty) return new Uint8Array();
  return concat(entries.flatMap((entry) => [entry, encoder.encode("\n")]));
}

/**
 * Native re-encodes log output to the configured encoding (see `LogConfig`); an empty name turns
 * a built-in layout's conversion off, while a user format still converts the message to UTF-8.
 * Waffle writes UTF-8 only, and refuses another output encoding before `log` prints anything,
 * whatever the layout.
 */
export function logOutputEncoding(name: string) {
  if (name === "" || isUtf8(name)) return name;
  throw new GitFailure("Waffle writes log output only in UTF-8", 129);
}

/** Native `is_encoding_utf8`. */
function isUtf8(name: string) {
  return /^utf-?8$/iu.test(name);
}

/** Native `same_encoding`. */
function sameEncoding(left: string, right: string) {
  if (isUtf8(left) && isUtf8(right)) return true;
  return left.toLowerCase() === right.toLowerCase();
}

/**
 * The names glibc's `iconv` gives ISO-8859-1, which native Git on Linux converts with. WHATWG
 * `TextDecoder` reads most of them as Windows-1252, which differs in 0x80 to 0x9F.
 */
const LATIN1_NAMES = new Set([
  "8859_1",
  "cp819",
  "csisolatin1",
  "ibm819",
  "iso-8859-1",
  "iso-ir-100",
  "iso8859-1",
  "iso88591",
  "iso_8859-1",
  "iso_8859-1:1987",
  "l1",
  "latin1",
  "osf00010001",
]);

/**
 * The commit buffer native `repo_logmsg_reencode` gives the formatter. It finds the `encoding`
 * header in the buffer as a C string, up to the first NUL. Without that header, in the output's
 * encoding, the buffer is used as it is. Otherwise native converts the C string, or copies it to
 * rewrite the header, so the result ends at that NUL. Waffle converts only from ISO-8859-1, and
 * refuses any other encoding with exit 128 rather than print bytes native would have converted.
 */
function logMessage(commit: WalkedCommit, output: string) {
  const bytes = (commit as { readonly bytes?: Uint8Array }).bytes;
  if (!bytes) throw new Error(`the walk did not keep the bytes of commit ${commit.oid}`);
  if (output === "") return bytes;
  const string = cString(bytes);
  const header = headerValue(string, "encoding");
  const encoding = header ?? "UTF-8";
  if (sameEncoding(encoding, output)) return header === undefined ? bytes : string;
  if (LATIN1_NAMES.has(encoding.toLowerCase())) return encoder.encode(latin1(string));
  throw new GitFailure(
    `Waffle cannot convert commit ${commit.oid} from encoding '${encoding}' to UTF-8`,
    128,
  );
}

/**
 * Native `find_header_mem`: the value of the first header line `<name> <value>` before the
 * first empty line.
 */
function headerValue(buffer: Uint8Array, name: string) {
  const key = encoder.encode(`${name} `);
  for (let line = 0; line < buffer.length; ) {
    const newline = buffer.indexOf(10, line);
    const end = newline < 0 ? buffer.length : newline;
    if (end === line) return undefined;
    if (end - line > key.length - 1 && startsWith(buffer, line, key))
      return latin1(buffer.subarray(line + key.length, end));
    line = end + 1;
  }
  return undefined;
}

function startsWith(buffer: Uint8Array, at: number, prefix: Uint8Array) {
  return prefix.every((byte, index) => buffer[at + index] === byte);
}

function latin1(bytes: Uint8Array) {
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return text;
}

/** The bytes before the first NUL, as C reads a string. */
function cString(bytes: Uint8Array) {
  const nul = bytes.indexOf(0);
  return nul < 0 ? bytes : bytes.subarray(0, nul);
}

/** Git's `isspace`: space, tab, LF and CR. */
function isSpace(byte: number) {
  return byte === 32 || byte === 9 || byte === 10 || byte === 13;
}

/**
 * `%s` or built-in `oneline`'s subject. A user format reads the message converted to UTF-8
 * after `parse_commit_header`; `oneline` reads it in the output encoding after `pp_header`.
 */
function formatSubject(commit: WalkedCommit, builtin: boolean, output: string) {
  if (!builtin) {
    const message = logMessage(commit, "UTF-8");
    return subject(message, messageStart(message));
  }
  const message = logMessage(commit, output);
  return subject(message, headerEnd(message));
}

/**
 * Native `skip_blank_lines` and `format_subject` from `start`: skip blank lines, then the lines
 * up to the next blank line, each without trailing whitespace, joined by a space.
 * `get_one_line` stops at a NUL, so the subject ends there.
 */
function subject(buffer: Uint8Array, start: number) {
  const message = cString(buffer.subarray(start));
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

/**
 * Native `parse_commit_header`'s message offset: the first empty line. A header line ends at a
 * newline or a NUL, and the scan goes on past the NUL; a NUL where a line starts ends it.
 */
function messageStart(buffer: Uint8Array) {
  let line = 0;
  while (line < buffer.length && buffer[line] !== 0) {
    let end = line;
    while (end < buffer.length && buffer[end] !== 0 && buffer[end] !== 10) end++;
    if (end === line) return line;
    line = end + 1;
  }
  return Math.min(line, buffer.length);
}

/**
 * Native `pp_header`'s end: it reads lines with `get_one_line`, which counts bytes up to a NUL
 * or through a newline, and stops after a line of one byte or at a NUL where a line starts. So
 * a NUL anywhere in the header leaves the subject empty.
 */
function headerEnd(buffer: Uint8Array) {
  let at = 0;
  while (true) {
    const length = oneLine(buffer, at);
    at += length;
    if (length <= 1) return at;
  }
}

/** Native `get_one_line`. */
function oneLine(buffer: Uint8Array, at: number) {
  let end = at;
  while (end < buffer.length && buffer[end] !== 0) {
    end++;
    if (buffer[end - 1] === 10) break;
  }
  return end - at;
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
