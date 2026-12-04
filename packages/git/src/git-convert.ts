import { GitConfigManager } from "#isomorphic-git/managers";
import { FileSystem } from "#isomorphic-git/models";
import { configBool, type GitContext } from "./git-context";
import type { GitFilesystem } from "./git-types";

/**
 * What a command's filesystem tells the patched upstream code (see `scripts/patch-git-source.ts`):
 * how to turn a work-tree file's bytes into the blob Git stores, and whether the executable bit
 * counts (`core.fileMode`).
 */
interface GitCommandHooks {
  toGit(path: string, bytes: Uint8Array): Promise<Uint8Array>;
  readonly fileMode: boolean;
}

/**
 * The caller's filesystem with this command's hooks. Native reads `core.autocrlf` and
 * `core.fileMode` when it starts, so a value it cannot parse fails the command before it writes.
 */
export async function commandFilesystem(
  context: Pick<GitContext, "fs" | "dir" | "gitdir">,
): Promise<GitFilesystem> {
  const config = await rawConfig(context);
  const autocrlf = parseAutocrlf(config("core.autocrlf"));
  const fileModeValue = config("core.filemode");
  const fileMode = fileModeValue === undefined || configBool("core.fileMode", fileModeValue);
  const attributes = new Attributes(context);
  const waffleCommand: GitCommandHooks = {
    fileMode,
    async toGit(path, bytes) {
      const relative = path.startsWith(`${context.dir}/`) ? path.slice(context.dir.length + 1) : path;
      return crlfToGit(bytes, crlfAction(await attributes.of(relative), autocrlf));
    },
  };
  // The upstream `FileSystem` binds `promises` only when it is an own enumerable property.
  return Object.create(context.fs, {
    promises: { value: context.fs.promises, enumerable: true },
    waffleCommand: { value: waffleCommand, enumerable: true },
  });
}

/** The last value of each config key as written, before upstream's schema converts it. */
async function rawConfig(context: Pick<GitContext, "fs" | "gitdir">) {
  const config = await GitConfigManager.get({ fs: new FileSystem(context.fs), gitdir: context.gitdir });
  const entries: { path?: string; value?: string | null }[] = config.parsedConfig;
  // Upstream records a key written without `=` as "true", as native reads it.
  return (path: string) => entries.findLast((entry) => entry.path === path)?.value ?? undefined;
}

type AutoCrlf = boolean | "input";

/** `core.autocrlf` as native `git_default_core_config` reads it: `input`, else a boolean. */
function parseAutocrlf(value: string | undefined): AutoCrlf {
  if (value === undefined) return false;
  if (value.toLowerCase() === "input") return "input";
  return configBool("core.autocrlf", value);
}

type CrlfAction = "binary" | "text" | "auto";

type AttributeValue = true | false | string;

/** Native `convert_attrs`, reduced to what checking a file in needs: convert or not, and how. */
function crlfAction(attributes: ReadonlyMap<string, AttributeValue>, autocrlf: AutoCrlf): CrlfAction {
  let action = checkCrlf(attributes.get("text")) ?? checkCrlf(attributes.get("crlf"));
  const eol = attributes.get("eol");
  if (action !== "binary" && (eol === "lf" || eol === "crlf")) action = action === "auto" ? "auto" : "text";
  if (action !== undefined) return action;
  return autocrlf === false ? "binary" : "auto";
}

/** Native `git_path_check_crlf` for checking in: `input` and set both mean text. */
function checkCrlf(value: AttributeValue | undefined): CrlfAction | undefined {
  if (value === true || value === "input") return "text";
  if (value === false) return "binary";
  if (value === "auto") return "auto";
  return undefined;
}

/**
 * Native `crlf_to_git`. Text drops each CR before an LF. Auto leaves a file alone that native's
 * `convert_is_binary` calls binary (a NUL, a lone CR, or too many control bytes); otherwise every
 * CR is part of a CRLF and goes. Bytes are never decoded, so a BOM or invalid UTF-8 stays.
 */
function crlfToGit(bytes: Uint8Array, action: CrlfAction): Uint8Array {
  if (action === "binary" || !bytes.length) return bytes;
  const stats = textStats(bytes);
  if (!stats.crlf) return bytes;
  if (action === "auto" && isBinary(stats)) return bytes;
  const output = new Uint8Array(bytes.length - stats.crlf);
  let length = 0;
  for (let index = 0; index < bytes.length; index++) {
    if (bytes[index] === 13 && bytes[index + 1] === 10) continue;
    output[length++] = bytes[index]!;
  }
  return output;
}

interface TextStats {
  crlf: number;
  loneCr: number;
  nul: number;
  printable: number;
  nonPrintable: number;
}

/** Native `gather_stats`. */
function textStats(bytes: Uint8Array): TextStats {
  const stats: TextStats = { crlf: 0, loneCr: 0, nul: 0, printable: 0, nonPrintable: 0 };
  for (let index = 0; index < bytes.length; index++) {
    const byte = bytes[index]!;
    if (byte === 13) {
      if (bytes[index + 1] === 10) {
        stats.crlf++;
        index++;
      } else stats.loneCr++;
      continue;
    }
    if (byte === 10) continue;
    countByte(stats, byte);
  }
  // A final ^Z (DOS end of file) is not counted as non-printable.
  if (bytes.at(-1) === 0o32) stats.nonPrintable--;
  return stats;
}

function countByte(stats: TextStats, byte: number) {
  // BS, HT, ESC and FF count as printable.
  if (byte >= 32 && byte !== 127) stats.printable++;
  else if ([8, 9, 27, 12].includes(byte)) stats.printable++;
  else stats.nonPrintable++;
  if (byte === 0) stats.nul++;
}

/** Native `convert_is_binary`. */
function isBinary(stats: TextStats) {
  return stats.loneCr > 0 || stats.nul > 0 || stats.printable >> 7 < stats.nonPrintable;
}

interface AttributeRule {
  readonly match: (path: string) => boolean;
  readonly attributes: readonly (readonly [string, AttributeValue | undefined])[];
}

/** Native's built-in macro: `binary` is `-diff -merge -text`. */
const BUILTIN_MACROS = new Map<string, readonly (readonly [string, AttributeValue | undefined])[]>([
  ["binary", [["diff", false], ["merge", false], ["text", false]]],
]);

/**
 * The attributes a path has from `.gitattributes` files in the work tree and from
 * `<gitdir>/info/attributes`, as native `git_check_attr` finds them: a deeper file overrides a
 * shallower one, `info/attributes` overrides both, and within a file a later line wins.
 */
class Attributes {
  private readonly files = new Map<string, Promise<readonly AttributeRule[]>>();
  private readonly macros = new Map(BUILTIN_MACROS);
  private readonly ready: Promise<void>;

  constructor(private readonly context: Pick<GitContext, "fs" | "dir" | "gitdir">) {
    // Macros may be defined only at the top level and in info/attributes, which reads second.
    this.ready = this.file("")
      .then(() => this.file(null))
      .then(() => undefined);
  }

  async of(path: string): Promise<ReadonlyMap<string, AttributeValue>> {
    await this.ready;
    const parts = path.split("/");
    const bases = parts.slice(0, -1).map((_, end) => parts.slice(0, end + 1).join("/"));
    const sources = await Promise.all([""].concat(bases).map((base) => this.file(base)));
    const rules = sources.flat().concat(await this.file(null));
    const result = new Map<string, AttributeValue>();
    for (const rule of rules) if (rule.match(path)) this.apply(result, rule.attributes);
    return result;
  }

  private apply(
    result: Map<string, AttributeValue>,
    attributes: readonly (readonly [string, AttributeValue | undefined])[],
  ) {
    for (const [name, value] of attributes) {
      if (value === undefined) result.delete(name);
      else result.set(name, value);
      const macro = value === true ? this.macros.get(name) : undefined;
      if (macro) this.apply(result, macro);
    }
  }

  /** The rules of `<base>/.gitattributes`, or of `info/attributes` for `null`. */
  private file(base: string | null) {
    const key = base ?? "\0info";
    const cached = this.files.get(key);
    if (cached) return cached;
    const path =
      base === null
        ? `${this.context.gitdir}/info/attributes`
        : `${this.context.dir}/${base ? `${base}/` : ""}.gitattributes`;
    const rules = readText(this.context.fs, path).then((text) =>
      this.parse(text, base ?? "", base === "" || base === null),
    );
    this.files.set(key, rules);
    return rules;
  }

  private parse(text: string | undefined, base: string, macrosAllowed: boolean) {
    const rules: AttributeRule[] = [];
    for (const line of (text ?? "").split("\n")) {
      const [pattern, ...states] = splitLine(line);
      if (!pattern || pattern.startsWith("#")) continue;
      const attributes = states.map(parseState);
      if (pattern.startsWith("[attr]")) {
        if (macrosAllowed) this.macros.set(pattern.slice(6), attributes);
        continue;
      }
      const match = pathMatcher(pattern, base);
      if (match) rules.push({ match, attributes });
    }
    return rules;
  }
}

async function readText(fs: GitFilesystem, path: string) {
  try {
    const bytes = await fs.promises.readFile(path);
    return typeof bytes === "string" ? bytes : new TextDecoder().decode(bytes);
  } catch {
    return undefined;
  }
}

/** A line's pattern and attribute states, split on blanks; a pattern may be C-quoted. */
function splitLine(line: string): string[] {
  const trimmed = line.replace(/^[\t\n\v\f\r ]+/u, "");
  if (!trimmed.startsWith('"')) return trimmed.split(/[\t\n\v\f\r ]+/u).filter(Boolean);
  const end = /^"((?:[^"\\]|\\.)*)"/u.exec(trimmed);
  if (!end) return [];
  const pattern = end[1]!.replace(/\\(.)/gu, (_, character: string) => unquote(character));
  return [pattern].concat(trimmed.slice(end[0].length).split(/[\t\n\v\f\r ]+/u).filter(Boolean));
}

function unquote(character: string) {
  const escapes: Record<string, string> = { n: "\n", t: "\t", r: "\r", a: "\x07", b: "\b" };
  return escapes[character] ?? character;
}

/** `attr` sets, `-attr` unsets, `!attr` leaves unspecified, `attr=value` sets a value. */
function parseState(state: string): readonly [string, AttributeValue | undefined] {
  if (state.startsWith("-")) return [state.slice(1), false];
  if (state.startsWith("!")) return [state.slice(1), undefined];
  const equals = state.indexOf("=");
  if (equals < 0) return [state, true];
  return [state.slice(0, equals), state.slice(equals + 1)];
}

/**
 * Native `path_matches` for a file: a pattern without a slash matches the file's name at any
 * depth below `base`; any other matches the path relative to `base` with `wildmatch`'s
 * WM_PATHNAME. A negative pattern is ignored, and a directory-only pattern never matches a file.
 */
function pathMatcher(pattern: string, base: string): ((path: string) => boolean) | undefined {
  if (pattern.startsWith("!") || pattern.endsWith("/")) return undefined;
  const prefix = base ? `${base}/` : "";
  if (!pattern.includes("/")) {
    const name = wildmatch(pattern);
    return (path) => path.startsWith(prefix) && name.test(path.slice(path.lastIndexOf("/") + 1));
  }
  const whole = wildmatch(pattern.startsWith("/") ? pattern.slice(1) : pattern);
  return (path) => path.startsWith(prefix) && whole.test(path.slice(prefix.length));
}

const CLASSES: Record<string, string> = {
  alnum: "a-zA-Z0-9",
  alpha: "a-zA-Z",
  blank: " \\t",
  cntrl: "\\x00-\\x1f\\x7f",
  digit: "0-9",
  graph: "!-~",
  lower: "a-z",
  print: " -~",
  punct: "!-\\/:-@\\[-`{-~",
  space: " \\t\\n\\v\\f\\r",
  upper: "A-Z",
  xdigit: "0-9a-fA-F",
};

/** Native `wildmatch` with WM_PATHNAME as a regular expression over the whole string. */
function wildmatch(pattern: string): RegExp {
  let source = "";
  for (let index = 0; index < pattern.length; index++) {
    const step = wildmatchStep(pattern, index);
    source += step.source;
    index = step.end;
  }
  return new RegExp(`^${source}$`, "su");
}

function wildmatchStep(pattern: string, index: number): { source: string; end: number } {
  const character = pattern[index]!;
  if (character === "\\") return { source: escape(pattern[index + 1] ?? "\\"), end: index + 1 };
  if (character === "?") return { source: "[^/]", end: index };
  if (character === "[") return bracket(pattern, index);
  if (character !== "*") return { source: escape(character), end: index };
  if (pattern[index + 1] !== "*") return { source: "[^/]*", end: index };
  const atStart = index === 0 || pattern[index - 1] === "/";
  const after = pattern[index + 2];
  if (!atStart || (after !== undefined && after !== "/")) return { source: "[^/]*", end: index + 1 };
  // `**/` matches any leading directories, none included; a final `/**` matches everything below.
  if (after === "/") return { source: "(?:.*/)?", end: index + 2 };
  return { source: ".*", end: index + 1 };
}

function bracket(pattern: string, start: number): { source: string; end: number } {
  let index = start + 1;
  const negate = pattern[index] === "!" || pattern[index] === "^";
  if (negate) index++;
  let body = "";
  for (let first = true; index < pattern.length && (first || pattern[index] !== "]"); first = false) {
    const named = /^\[:([a-z]+):\]/u.exec(pattern.slice(index));
    if (named && CLASSES[named[1]!]) {
      body += CLASSES[named[1]!];
      index += named[0].length;
      continue;
    }
    if (pattern[index] === "\\") index++;
    const literal = pattern[index] ?? "";
    body += literal === "-" && body && pattern[index + 1] !== "]" ? "-" : escape(literal);
    index++;
  }
  // An unclosed bracket is a literal `[`. A class never matches `/` under WM_PATHNAME.
  if (index >= pattern.length) return { source: "\\[", end: start };
  return { source: negate ? `[^/${body}]` : `(?!/)[${body}]`, end: index };
}

function escape(character: string) {
  return character.replace(/[.*+?^${}()|[\]\\/-]/gu, "\\$&");
}
