import * as git from "#isomorphic-git";
import { GitConfigManager } from "#isomorphic-git";
import { FileSystem } from "#isomorphic-git/models";
import { configBool, GitFailure, type GitContext } from "./git-context";
import { nestedRepository } from "./git-nested";
import { wildmatch } from "./git-wildmatch";
import type { GitFilesystem } from "./git-types";

/**
 * What a command's filesystem tells the patched upstream code (see `scripts/patch-git-source.ts`):
 * how to turn a work-tree file's bytes into the blob Git stores, and whether the executable bit
 * counts (`core.fileMode`). `write` is set when the blob is stored, as native passes
 * `INDEX_WRITE_OBJECT`; only then does `core.safecrlf` apply. `checked` refuses as a write does
 * but prints no warning: `checkConversions` already printed the path's, in native's order.
 */
interface GitCommandHooks {
  toGit(path: string, bytes: Uint8Array, write: Write): Promise<Uint8Array>;
  readonly fileMode: boolean;
  /** Whether a link is checked out as a link (`core.symlinks`). */
  readonly symlinks: boolean;
  /** Whether work-tree names match without case (`core.ignoreCase`). */
  readonly ignoreCase: boolean;
  /** Run `core.safecrlf`'s check for one work-tree file, as storing it would. */
  check(path: string): Promise<void>;
  /** The index the command's preflight read: each path's stage-0 object, else stage 2. */
  readonly index: IndexBlobs;
  /**
   * Whether the work-tree directory at the absolute `path` holds a repository of its own,
   * which the status walk lists as one untracked entry and never enters.
   */
  nestedRepository(path: string): Promise<boolean>;
  /** Whether `path`'s `diff` attribute makes its content binary or text, or undefined to look. */
  diffBinary(path: string): Promise<boolean | undefined>;
}

/** The caller's filesystem as `commandFilesystem` returns it. */
type Write = boolean | "checked";

type CommandFilesystem = GitFilesystem & { readonly waffleCommand?: GitCommandHooks };

type CommandContext = Pick<GitContext, "fs" | "dir" | "gitdir"> & {
  /** Prints one `warning:` line, as native `warning()` does. */
  readonly warn: (message: string) => Promise<void>;
};

/**
 * The caller's filesystem with this command's hooks. Native reads the core settings when it
 * starts, so a value it cannot parse fails the command before it writes.
 */
export async function commandFilesystem(context: CommandContext): Promise<GitFilesystem> {
  const entries = await configEntries(context);
  const settings = coreSettings(entries);
  let ignoreCase: boolean | undefined;
  const attributes = new Attributes(context);
  const index = new IndexBlobs(context);
  const convert = async (path: string, bytes: Uint8Array, write: Write) => {
    const relative = repositoryPath(context.dir, path);
    const action = crlfAction(await attributes.of(relative), settings);
    return crlfToGit({ path: relative, bytes, action, settings, index, write, warn: context.warn });
  };
  const waffleCommand: GitCommandHooks = {
    fileMode: settings.fileMode,
    symlinks: settings.symlinks,
    // Read when a walk first asks, so a command that never walks the work tree, such as
    // `config`, does not refuse a value it cannot parse.
    get ignoreCase() {
      return (ignoreCase ??= ignoreCaseSetting(entries));
    },
    index,
    toGit: convert,
    nestedRepository: (path) => nestedRepository(context.fs, path, context.gitdir),
    diffBinary: async (path) => driverBinary((await attributes.of(path)).get("diff"), entries),
    async check(path) {
      if (settings.safecrlf === "off") return;
      const absolute = `${context.dir === "/" ? "" : context.dir}/${path}`;
      if (crlfAction(await attributes.of(path), settings) === "binary") return;
      const stats = await context.fs.promises.lstat(absolute);
      if (!stats.isFile()) return;
      await convert(absolute, await readFile(context.fs, absolute), true);
    },
  };
  // The upstream `FileSystem` binds `promises` only when it is an own enumerable property.
  return Object.create(context.fs, {
    promises: { value: context.fs.promises, enumerable: true },
    waffleCommand: { value: waffleCommand, enumerable: true },
  });
}

/**
 * The path below the work tree. Upstream joins `${dir}/${path}`, so a work tree at `/` gives
 * `//f`; repeated slashes are collapsed first.
 */
function repositoryPath(dir: string, path: string) {
  const canonical = path.replace(/\/{2,}/gu, "/");
  const prefix = dir === "/" ? "/" : `${dir}/`;
  return canonical.startsWith(prefix) ? canonical.slice(prefix.length) : canonical;
}

/**
 * Native `add_files` converts each path in index order and dies at the first `core.safecrlf`
 * refusal, before it writes the index. Checking every path first prints the warnings in that
 * order, which upstream's concurrent `add` would not; its stored read refuses again, silently.
 */
export async function checkConversions(fs: GitFilesystem, paths: readonly string[]) {
  const hooks = (fs as CommandFilesystem).waffleCommand;
  for (const path of paths) await hooks?.check(path);
}

/** Whether the executable bit counts (`core.fileMode`), as the command started with it. */
export function trustsExecutableBit(fs: GitFilesystem) {
  return (fs as CommandFilesystem).waffleCommand?.fileMode !== false;
}

/** Whether a link is checked out as a link (`core.symlinks`), as the command started with it. */
export function trustsSymlinks(fs: GitFilesystem) {
  return (fs as CommandFilesystem).waffleCommand?.symlinks !== false;
}

/** Whether work-tree names match without case (`core.ignoreCase`), parsed when first asked. */
export function ignoresCase(fs: GitFilesystem) {
  return (fs as CommandFilesystem).waffleCommand?.ignoreCase === true;
}

/** Give the command's conversion the index its preflight read, for `has_crlf_in_index`. */
export function recordIndex(fs: GitFilesystem, entries: ReadonlyMap<string, string>) {
  (fs as CommandFilesystem).waffleCommand?.index.record(entries);
}

/**
 * Whether `diff` and friends treat `path` as binary because its `diff` attribute says so: true
 * for `-diff` (as the `binary` macro sets), false for `diff`, and undefined where native looks
 * at the bytes.
 */
export function declaresBinary(fs: GitFilesystem, path: string) {
  return (fs as CommandFilesystem).waffleCommand?.diffBinary(path) ?? Promise.resolve(undefined);
}

/**
 * Native `userdiff_find_by_path` (userdiff.c, Git v2.56.0): a set `diff` is the text driver and an
 * unset one the binary driver. A named driver is binary or text by its last `diff.<name>.binary`,
 * and with none, or with no attribute, the content decides.
 */
function driverBinary(diff: AttributeValue | undefined, entries: readonly ConfigEntry[]) {
  if (diff === undefined) return undefined;
  if (typeof diff === "boolean") return !diff;
  const key = `diff.${diff}.binary`;
  let binary: boolean | undefined;
  for (const { path, value } of entries) {
    if (path !== key || value === undefined || value === null) continue;
    binary = bool(key, value);
  }
  return binary;
}

/** Every config assignment in file order, before upstream's schema converts it. */
async function configEntries(context: Pick<GitContext, "fs" | "gitdir">) {
  const config = await GitConfigManager.get({ fs: new FileSystem(context.fs), gitdir: context.gitdir });
  const entries: readonly ConfigEntry[] = config.parsedConfig;
  return entries;
}

/** A parsed config line: a key written without `=` has the value `true`, as native's NULL. */
interface ConfigEntry {
  readonly path?: string;
  readonly value?: string | null | true;
}

type AutoCrlf = boolean | "input";
type SafeCrlf = "die" | "warn" | "off";
type Eol = "lf" | "crlf" | undefined;

interface CoreSettings {
  autocrlf: AutoCrlf;
  safecrlf: SafeCrlf;
  eol: Eol;
  fileMode: boolean;
  symlinks: boolean;
}

/**
 * Native `git_default_core_config` (environment.c, Git v2.56.0) reads each assignment as the
 * config file lists it, so a bad value fails the command even when a later line replaces it. A
 * key written without `=` is true for the four booleans, as for `core.ignoreCase`, as
 * `git_config_bool` reads NULL, and leaves `core.eol` unset.
 */
function coreSettings(entries: readonly ConfigEntry[]): CoreSettings {
  const settings: CoreSettings = { autocrlf: false, safecrlf: "warn", eol: undefined, fileMode: true, symlinks: true };
  for (const { path, value } of entries) {
    if (value === undefined || value === null) continue;
    if (path === "core.autocrlf") settings.autocrlf = parseAutocrlf(value);
    else if (path === "core.safecrlf") settings.safecrlf = parseSafecrlf(value);
    else if (path === "core.eol") settings.eol = parseEol(value);
    else if (path === "core.filemode") settings.fileMode = bool("core.filemode", value);
    else if (path === "core.symlinks") settings.symlinks = bool("core.symlinks", value);
  }
  return settings;
}

/** `core.ignoreCase` as `coreSettings` reads the others: a bad value fails even if replaced. */
function ignoreCaseSetting(entries: readonly ConfigEntry[]) {
  let ignoreCase = false;
  for (const { path, value } of entries) {
    if (path !== "core.ignorecase" || value === undefined || value === null) continue;
    ignoreCase = bool("core.ignorecase", value);
  }
  return ignoreCase;
}

function bool(name: string, value: string | true) {
  return value === true || configBool(name, value);
}

function parseAutocrlf(value: string | true): AutoCrlf {
  if (value !== true && value.toLowerCase() === "input") return "input";
  return bool("core.autocrlf", value);
}

function parseSafecrlf(value: string | true): SafeCrlf {
  if (value !== true && value.toLowerCase() === "warn") return "warn";
  return bool("core.safecrlf", value) ? "die" : "off";
}

/** `native` is LF on every platform Waffle runs Git for. */
function parseEol(value: string | true): Eol {
  if (value === true) return undefined;
  const word = value.toLowerCase();
  if (word === "crlf") return "crlf";
  if (word === "lf" || word === "native") return "lf";
  return undefined;
}

/** Native `convert_crlf_action`, after `convert_attrs` has decided it. */
type CrlfAction = "binary" | "text-input" | "text-crlf" | "auto" | "auto-input" | "auto-crlf";

type AttributeValue = true | false | string;

/** Native `convert_attrs` (convert.c), reduced to what checking a file in needs. */
function crlfAction(attributes: ReadonlyMap<string, AttributeValue>, settings: CoreSettings): CrlfAction {
  const declared = checkCrlf(attributes.get("text")) ?? checkCrlf(attributes.get("crlf"));
  const action = declared === "binary" ? declared : withEol(declared, attributes.get("eol"));
  if (action === "text") return textEolIsCrlf(settings) ? "text-crlf" : "text-input";
  if (action !== undefined) return action;
  if (settings.autocrlf === false) return "binary";
  return settings.autocrlf === true ? "auto-crlf" : "auto-input";
}

type DeclaredAction = "binary" | "text" | "text-input" | "auto";

/** Native `git_path_check_crlf`. */
function checkCrlf(value: AttributeValue | undefined): DeclaredAction | undefined {
  if (value === true) return "text";
  if (value === false) return "binary";
  if (value === "input") return "text-input";
  if (value === "auto") return "auto";
  return undefined;
}

/** The `eol` attribute makes a path text, or picks auto's line ending. */
function withEol(action: Exclude<DeclaredAction, "binary"> | undefined, eol: AttributeValue | undefined) {
  if (eol !== "lf" && eol !== "crlf") return action;
  if (action === "auto") return eol === "lf" ? "auto-input" : "auto-crlf";
  return eol === "lf" ? "text-input" : "text-crlf";
}

/** Native `text_eol_is_crlf`. */
function textEolIsCrlf(settings: CoreSettings) {
  if (settings.autocrlf !== false) return settings.autocrlf === true;
  return settings.eol === "crlf";
}

function isAuto(action: CrlfAction) {
  return action === "auto" || action === "auto-input" || action === "auto-crlf";
}

/** Native `output_eol`: the line ending checkout would write. */
function outputEol(action: CrlfAction, settings: CoreSettings): Eol {
  if (action === "binary") return undefined;
  if (action === "text-crlf" || action === "auto-crlf") return "crlf";
  if (action === "text-input" || action === "auto-input") return "lf";
  return textEolIsCrlf(settings) ? "crlf" : "lf";
}

interface Conversion {
  readonly path: string;
  readonly bytes: Uint8Array;
  readonly action: CrlfAction;
  readonly settings: CoreSettings;
  readonly index: IndexBlobs;
  readonly write: Write;
  readonly warn: (message: string) => Promise<void>;
}

/**
 * Native `crlf_to_git`. Text drops each CR before an LF. Auto leaves a file alone that native's
 * `convert_is_binary` calls binary (a NUL, a lone CR, or too many control bytes), and one whose
 * indexed blob already has CRLF; otherwise every CR is part of a CRLF and goes. Bytes are never
 * decoded, so a BOM or invalid UTF-8 stays. A write checks the round trip `core.safecrlf` asks for.
 */
async function crlfToGit(conversion: Conversion): Promise<Uint8Array> {
  const { bytes, action } = conversion;
  if (action === "binary" || !bytes.length) return bytes;
  const stats = textStats(bytes);
  let convert = stats.crlf > 0;
  if (isAuto(action) && isBinary(stats)) return bytes;
  if (convert && isAuto(action) && (await conversion.index.hasCrlf(conversion.path))) convert = false;
  if (conversion.write && conversion.settings.safecrlf !== "off") await checkRoundTrip(conversion, stats, convert);
  if (!convert) return bytes;
  const output = new Uint8Array(bytes.length - stats.crlf);
  let length = 0;
  for (let index = 0; index < bytes.length; index++) {
    if (bytes[index] === 13 && bytes[index + 1] === 10) continue;
    output[length++] = bytes[index]!;
  }
  return output;
}

/** Native `check_global_conv_flags_eol`: would `git add` then `git checkout` give the file back? */
async function checkRoundTrip(conversion: Conversion, stats: TextStats, convert: boolean) {
  const after = { ...stats };
  if (convert) {
    after.loneLf += after.crlf;
    after.crlf = 0;
  }
  if (willConvertLfToCrlf(after, outputEol(conversion.action, conversion.settings), conversion.action)) {
    after.crlf += after.loneLf;
    after.loneLf = 0;
  }
  const { path, settings } = conversion;
  if (stats.crlf && !after.crlf) {
    if (settings.safecrlf === "die") throw new GitFailure(`CRLF would be replaced by LF in ${path}`, 128);
    if (conversion.write === true)
      await conversion.warn(`in the working copy of '${path}', CRLF will be replaced by LF the next time Git touches it`);
  } else if (stats.loneLf && !after.loneLf) {
    if (settings.safecrlf === "die") throw new GitFailure(`LF would be replaced by CRLF in ${path}`, 128);
    if (conversion.write === true)
      await conversion.warn(`in the working copy of '${path}', LF will be replaced by CRLF the next time Git touches it`);
  }
}

/** Native `will_convert_lf_to_crlf`. */
function willConvertLfToCrlf(stats: TextStats, eol: Eol, action: CrlfAction) {
  if (eol !== "crlf" || !stats.loneLf) return false;
  if (!isAuto(action)) return true;
  return !stats.loneCr && !stats.crlf && !isBinary(stats);
}

interface TextStats {
  crlf: number;
  loneCr: number;
  loneLf: number;
  nul: number;
  printable: number;
  nonPrintable: number;
}

/** Native `gather_stats`. */
function textStats(bytes: Uint8Array): TextStats {
  const stats: TextStats = { crlf: 0, loneCr: 0, loneLf: 0, nul: 0, printable: 0, nonPrintable: 0 };
  for (let index = 0; index < bytes.length; index++) {
    const byte = bytes[index]!;
    if (byte === 13) {
      if (bytes[index + 1] === 10) {
        stats.crlf++;
        index++;
      } else stats.loneCr++;
      continue;
    }
    if (byte === 10) stats.loneLf++;
    else countByte(stats, byte);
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

/**
 * The blobs of the index the command's preflight read, for native `has_crlf_in_index`: the
 * stage-0 entry, else stage 2 during a merge (`read_blob_data_from_index`). The preflight reads
 * the index through upstream's parser before any conversion; a conversion cannot read it then,
 * because upstream may be inside its index manager when it converts a file.
 */
class IndexBlobs {
  private entries: ReadonlyMap<string, string> | undefined;

  constructor(private readonly context: Pick<GitContext, "fs" | "gitdir">) {}

  record(entries: ReadonlyMap<string, string>) {
    this.entries = entries;
  }

  async hasCrlf(path: string): Promise<boolean> {
    if (!this.entries) throw new Error("internal error: the index was converted against before its preflight read it");
    const oid = this.entries.get(path);
    if (oid === undefined) return false;
    const { blob } = await git.readBlob({ fs: this.context.fs, gitdir: this.context.gitdir, oid });
    if (!blob.includes(13)) return false;
    const stats = textStats(blob);
    return !isBinary(stats) && stats.crlf > 0;
  }
}

/** An attribute's state: set, unset, a value, or `!attr`'s explicit unspecified. */
type AttributeState = AttributeValue | null;
type States = readonly (readonly [string, AttributeState])[];

interface AttributeRule {
  readonly match: (path: Uint8Array, basename: Uint8Array) => boolean;
  readonly states: States;
}

interface AttributeFile {
  readonly rules: readonly AttributeRule[];
  readonly macros: ReadonlyMap<string, States>;
}

/** Native's built-in macro: `binary` is `-diff -merge -text`. */
const BUILTIN_MACROS: ReadonlyMap<string, States> = new Map([
  ["binary", [["diff", false], ["merge", false], ["text", false]] as const],
]);

/**
 * The attributes a path has from `.gitattributes` files in the work tree and from
 * `<gitdir>/info/attributes`, as native `collect_some_attrs` (attr.c, Git v2.56.0) finds them.
 * Files are read the first time a path needs them. `info/attributes` has the highest precedence,
 * then the deepest directory's file up to the top level's; within a file a later line wins. Each
 * attribute takes the first state found in that order, and a macro set to true adds its own
 * states the same way. Macros come from the top-level file and `info/attributes`.
 */
class Attributes {
  private readonly files = new Map<string, Promise<AttributeFile>>();

  constructor(private readonly context: Pick<GitContext, "fs" | "dir" | "gitdir"> & Pick<Conversion, "warn">) {}

  async of(path: string): Promise<ReadonlyMap<string, AttributeValue>> {
    const parts = path.split("/");
    const directories = parts.slice(0, -1).map((_, end) => parts.slice(0, end + 1).join("/"));
    // Highest precedence first: info/attributes, then the deepest directory up to the top level.
    const sources = [this.file(null)].concat(directories.reverse().map((base) => this.file(base)), this.file(""));
    const stack = await Promise.all(sources);
    const macros = new Map(BUILTIN_MACROS);
    for (let index = stack.length - 1; index >= 0; index--)
      for (const [name, states] of stack[index]!.macros) macros.set(name, states);
    const bytes = new TextEncoder().encode(path);
    const basename = bytes.subarray(bytes.lastIndexOf(0x2f) + 1);
    const values = new Map<string, AttributeState>();
    for (const { rules } of stack)
      for (let index = rules.length - 1; index >= 0; index--)
        if (rules[index]!.match(bytes, basename)) fill(values, rules[index]!.states, macros);
    const result = new Map<string, AttributeValue>();
    for (const [name, value] of values) if (value !== null) result.set(name, value);
    return result;
  }

  /** The rules of `<base>/.gitattributes`, or of `info/attributes` for `null`. */
  private file(base: string | null) {
    const key = base ?? "\0info";
    const cached = this.files.get(key);
    if (cached) return cached;
    const path =
      base === null
        ? `${this.context.gitdir}/info/attributes`
        : `${this.context.dir === "/" ? "" : this.context.dir}/${base ? `${base}/` : ""}.gitattributes`;
    const shown = `${base ? `${base}/` : ""}.gitattributes`;
    const read = base === null ? readBytes(this.context.fs, path) : this.inTree(path, shown);
    const file = read.then(async (bytes) => {
      const warnings: string[] = [];
      const parsed = parseAttributes(bytes, base ?? "", base === "" || base === null, warnings);
      for (const warning of warnings) await this.context.warn(warning);
      return parsed;
    });
    this.files.set(key, file);
    return file;
  }

  /**
   * A `.gitattributes` in the work tree, which native opens with `O_NOFOLLOW` (attr.c
   * `READ_ATTR_NOFOLLOW`): a symbolic link fails with ELOOP, which native warns about and skips.
   * `info/attributes` is followed.
   */
  private async inTree(path: string, shown: string) {
    const stats = await this.context.fs.promises.lstat(path).catch(() => undefined);
    if (!stats?.isSymbolicLink()) return readBytes(this.context.fs, path);
    await this.context.warn(`unable to access '${shown}': Too many levels of symbolic links`);
    return undefined;
  }
}

/** Native `fill_one`: a state counts only for an attribute no higher rule has decided. */
function fill(values: Map<string, AttributeState>, states: States, macros: ReadonlyMap<string, States>) {
  const todo = states.slice();
  for (let state = todo.pop(); state; state = todo.pop()) {
    const [name, value] = state;
    if (values.has(name)) continue;
    values.set(name, value);
    const macro = value === true ? macros.get(name) : undefined;
    if (macro) for (const item of macro) todo.push(item);
  }
}

async function readBytes(fs: GitFilesystem, path: string) {
  try {
    return await readFile(fs, path);
  } catch {
    return undefined;
  }
}

async function readFile(fs: GitFilesystem, path: string) {
  const bytes = await fs.promises.readFile(path);
  return typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes;
}

const BLANK = " \t\r\n";
const MAX_LINE = 2048;
const MACRO_PREFIX = "[attr]";
const NEGATIVE_PATTERN = "Negative patterns are ignored in git attributes\nUse '\\!' for literal leading exclamation.";

/**
 * Native `read_attr_from_file` and `parse_attr_line`. The file is read as bytes, one character
 * per byte, so a pattern matches path bytes. A line with an invalid attribute name, a negative
 * pattern, or a macro outside the top level and `info/attributes` is ignored, as native does.
 * The lines native ignores with a `warning()` add it to `warnings`.
 */
function parseAttributes(
  bytes: Uint8Array | undefined,
  base: string,
  macrosAllowed: boolean,
  warnings: string[],
): AttributeFile {
  const rules: AttributeRule[] = [];
  const macros = new Map<string, States>();
  const text = bytes ? Array.from(bytes, (byte) => String.fromCharCode(byte)).join("") : "";
  for (const [number, raw] of text.split("\n").entries()) {
    const line = attributeLine(raw, number);
    const start = skipBlank(line, 0);
    if (start === line.length || line[start] === "#") continue;
    if (line.length >= MAX_LINE) {
      warnings.push(`ignoring overly long attributes line ${number + 1}`);
      continue;
    }
    const parsed = parseLine(line);
    if (!parsed) continue;
    if (parsed.macro !== undefined) {
      if (macrosAllowed) macros.set(parsed.macro, parsed.states);
      continue;
    }
    if (parsed.pattern.startsWith("!")) warnings.push(NEGATIVE_PATTERN);
    const rule = attributeRule(parsed.pattern, parsed.states, base);
    if (rule) rules.push(rule);
  }
  return { rules, macros };
}

/** A line as `strbuf_getline` gives it, without a first line's BOM, cut at a NUL. */
function attributeLine(raw: string, number: number) {
  let line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
  if (number === 0 && line.startsWith("\xef\xbb\xbf")) line = line.slice(3);
  const nul = line.indexOf("\0");
  return nul < 0 ? line : line.slice(0, nul);
}

function parseLine(line: string): { pattern: string; macro?: string; states: States } | undefined {
  const start = skipBlank(line, 0);
  const quoted = line[start] === '"' ? unquoteC(line, start) : undefined;
  const nameEnd = quoted ? quoted.end : tokenEnd(line, start);
  const name = quoted ? quoted.value : line.slice(start, nameEnd);
  const states = parseStates(line.slice(skipBlank(line, nameEnd)));
  if (!states) return undefined;
  if (name.length <= MACRO_PREFIX.length || !name.startsWith(MACRO_PREFIX)) return { pattern: name, states };
  const rest = name.slice(MACRO_PREFIX.length);
  const from = skipBlank(rest, 0);
  const macro = rest.slice(from, tokenEnd(rest, from));
  return validName(macro) ? { pattern: name, macro, states } : undefined;
}

function skipBlank(text: string, from: number) {
  let index = from;
  while (index < text.length && BLANK.includes(text[index]!)) index++;
  return index;
}

function tokenEnd(text: string, from: number) {
  let index = from;
  while (index < text.length && !BLANK.includes(text[index]!)) index++;
  return index;
}

/** Native `parse_attr`: `attr` sets, `-attr` unsets, `!attr` leaves unspecified, `attr=value`. */
function parseStates(text: string): States | undefined {
  const states: (readonly [string, AttributeState])[] = [];
  for (let index = 0; index < text.length; index = skipBlank(text, index)) {
    const end = tokenEnd(text, index);
    const token = text.slice(index, end);
    index = end;
    const state = parseState(token);
    if (!state) return undefined;
    states.push(state);
  }
  return states;
}

function parseState(token: string): readonly [string, AttributeState] | undefined {
  const equals = token.indexOf("=");
  const prefix = token[0] === "-" || token[0] === "!" ? token[0] : "";
  const name = token.slice(prefix.length, equals < 0 ? token.length : equals);
  if (!validName(name)) return undefined;
  if (prefix) return [name, prefix === "-" ? false : null];
  return equals < 0 ? [name, true] : [name, token.slice(equals + 1)];
}

/** Native `attr_name_valid`, and `attr_name_reserved`'s `builtin_` names. */
function validName(name: string) {
  return /^[A-Za-z0-9_.][-A-Za-z0-9_.]*$/u.test(name) && !name.startsWith("builtin_");
}

const C_ESCAPES: Record<string, string> = { a: "\x07", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v", "\\": "\\", '"': '"' };

/** Native `unquote_c_style`; a pattern that fails to unquote is read as written. */
function unquoteC(line: string, start: number): { value: string; end: number } | undefined {
  let value = "";
  for (let index = start + 1; index < line.length; index++) {
    const character = line[index]!;
    if (character === '"') return { value, end: index + 1 };
    if (character !== "\\") {
      value += character;
      continue;
    }
    const escaped = cEscape(line, index + 1);
    if (!escaped) return undefined;
    value += escaped.value;
    index = escaped.end - 1;
  }
  return undefined;
}

function cEscape(line: string, at: number): { value: string; end: number } | undefined {
  const character = line[at] ?? "";
  if (C_ESCAPES[character]) return { value: C_ESCAPES[character], end: at + 1 };
  const octal = /^[0-3][0-7]{2}/u.exec(line.slice(at, at + 3));
  return octal ? { value: String.fromCharCode(Number.parseInt(octal[0], 8)), end: at + 3 } : undefined;
}

/**
 * Native `parse_path_pattern` and `path_matches` for a file. A negative pattern drops the line,
 * and a directory-only pattern never matches a file. A pattern without a slash matches the file's
 * name with `wildmatch` and no flags; any other matches the path below `base` with WM_PATHNAME.
 */
function attributeRule(pattern: string, states: States, base: string): AttributeRule | undefined {
  if (pattern.startsWith("!") || pattern.endsWith("/")) return undefined;
  const bytes = Uint8Array.from(pattern, (character) => character.charCodeAt(0));
  if (!pattern.includes("/")) return { states, match: (_, basename) => wildmatch(bytes, basename, false) };
  const anchored = bytes[0] === 0x2f ? bytes.subarray(1) : bytes;
  const prefix = new TextEncoder().encode(base ? `${base}/` : "");
  const match = (path: Uint8Array) =>
    startsWith(path, prefix) && wildmatch(anchored, path.subarray(prefix.length), true);
  return { states, match };
}

function startsWith(bytes: Uint8Array, prefix: Uint8Array) {
  return bytes.length >= prefix.length && prefix.every((byte, index) => bytes[index] === byte);
}
