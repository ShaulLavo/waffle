import { packIndexObjects } from "#isomorphic-git";
import { GitFailure, type GitContext } from "./git-context";
import { badConfigVariable, configLines, type ConfigLine } from "./git-refs";

/** An abbreviation length, or `auto` for native's length from the repository's size. */
export type AbbrevLength = number | "auto";

/**
 * `core.abbrev` as native `git_default_core_config` reads it, once per assignment in file order,
 * so an invalid one ends the command with exit 128 even when a later one is valid; the last
 * one wins. Unset or `auto` is automatic, false or empty is a full object ID, and anything else
 * is a config integer of at least 4. A length beyond 40 prints full object IDs.
 */
export async function abbrevSetting(context: GitContext): Promise<AbbrevLength> {
  let setting: AbbrevLength = "auto";
  for (const entry of await configLines(context))
    if (isCoreAbbrev(entry)) setting = await abbrevValue(context, entry);
  return setting;
}

function isCoreAbbrev({ section, subsection, name }: ConfigLine) {
  if (subsection != null) return false;
  return section?.toLowerCase() === "core" && name?.toLowerCase() === "abbrev";
}

export async function abbrevValue(context: GitContext, entry: ConfigLine): Promise<AbbrevLength> {
  const { value, line } = entry;
  if (typeof value !== "string")
    return badConfigVariable(context, "core.abbrev", line, "missing value for 'core.abbrev'");
  if (/^auto$/iu.test(value)) return "auto";
  if (/^(?:|false|no|off)$/iu.test(value)) return 40;
  const length = configInt(value);
  if (length >= 4) return Math.min(length, 40);
  return badConfigVariable(context, "core.abbrev", line, `abbrev length out of range: ${length}`);
}

/**
 * Native `git_parse_signed` for an `int`: a C integer (`0x` hex, `0b` binary, as glibc's C23
 * `strtoimax` reads it on the Linux build, `0` octal) and a k/m/g unit.
 */
const C_INTEGER = /^[\t\n\v\f\r ]*([+-]?)(0[xX][\da-fA-F]+|0[bB][01]+|0[0-7]*|[1-9]\d*)(.*)$/su;
const UNITS = new Map([
  ["", 1],
  ["k", 1024],
  ["m", 1024 ** 2],
  ["g", 1024 ** 3],
]);
const INT_MAX = 2 ** 31 - 1;

function configInt(text: string) {
  const [, sign = "", digits = "", unit = ""] = C_INTEGER.exec(text) ?? [];
  const factor = UNITS.get(unit.toLowerCase());
  if (digits === "" || factor === undefined) throw badNumber(text, "invalid unit");
  const base = radix(digits);
  const magnitude = Number.parseInt(base === 2 ? digits.slice(2) : digits, base);
  const value = magnitude * factor * (sign === "-" ? -1 : 1);
  if (value > INT_MAX || value < -INT_MAX - 1) throw badNumber(text, "out of range");
  return value;
}

function radix(digits: string) {
  if (/^0[xX]/u.test(digits)) return 16;
  if (/^0[bB]/u.test(digits)) return 2;
  return digits.startsWith("0") ? 8 : 10;
}

function badNumber(text: string, reason: string) {
  return new GitFailure(`bad numeric config value '${text}' for 'core.abbrev': ${reason}`, 128);
}

/** Abbreviates object IDs for one command. */
export type Abbreviate = (oid: string, length: AbbrevLength) => Promise<string>;

/**
 * The shortest prefix of an object ID, at least `length` long, that names only that object, as
 * native `repo_find_unique_abbrev` finds it. Two IDs that share four or more hexadecimal digits
 * share their first byte, so a lookup needs only the objects under that byte: one loose fan-out
 * directory and that byte's range of each pack index. Each is read once per command, and the
 * pack indexes through upstream's cache, which object reads share. A pack whose index native
 * refuses is skipped, and a version 1 index is refused.
 */
export function abbreviator(context: GitContext): Abbreviate {
  const fanouts = new Map<string, Promise<readonly string[]>>();
  let packs: Promise<Packs> | undefined;
  return async (oid, length) => {
    // A full object ID names itself, so native reads no index for it.
    if (length !== "auto" && length >= 40) return oid;
    packs ??= packIndexes(context);
    const minimum = length === "auto" ? automaticLength(await packs) : length;
    if (minimum >= 40) return oid;
    const byte = oid.slice(0, 2);
    let objects = fanouts.get(byte);
    if (!objects) {
      objects = objectsUnder(context, byte, packs);
      fanouts.set(byte, objects);
    }
    return unique(await objects, oid, minimum);
  };
}

/**
 * Native's automatic length: half the bits of the packed object count, rounded up, and at least
 * 7. Like native `odb_count_objects`, the count is 0 when a pack index cannot be read.
 */
function automaticLength(packs: Packs) {
  const count = packs.complete ? packs.indexes.reduce((total, ids) => total + ids.length, 0) : 0;
  const bits = Math.max(Math.floor(Math.log2(count)), 0) + 1;
  return Math.max(Math.ceil(bits / 2), 7);
}

/** The prefix of `oid` one digit longer than it shares with either neighbour in `objects`. */
function unique(objects: readonly string[], oid: string, minimum: number) {
  const at = lowerBound(objects, oid);
  const after = objects[at] === oid ? objects[at + 1] : objects[at];
  const shared = Math.max(commonPrefix(oid, objects[at - 1]), commonPrefix(oid, after));
  return oid.slice(0, Math.min(40, Math.max(minimum, shared + 1)));
}

function lowerBound(objects: readonly string[], oid: string) {
  let low = 0;
  let high = objects.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (objects[middle]! < oid) low = middle + 1;
    else high = middle;
  }
  return low;
}

function commonPrefix(oid: string, other: string | undefined) {
  if (other === undefined) return 0;
  let length = 0;
  while (length < 40 && oid[length] === other[length]) length++;
  return length;
}

/** Every object ID under one fan-out byte, loose or packed, sorted and without duplicates. */
async function objectsUnder(
  context: GitContext,
  byte: string,
  packs: Promise<Packs>,
): Promise<readonly string[]> {
  // Awaited together, so a failure in either reaches the caller and neither is left unhandled.
  const [loose, { indexes }] = await Promise.all([looseObjects(context, byte), packs]);
  const packed = indexes.flatMap((ids) => byteRange(ids, byte));
  const sorted = loose.concat(packed).sort();
  return sorted.filter((oid, index) => oid !== sorted[index - 1]);
}

async function looseObjects(context: GitContext, byte: string) {
  const names = await list(context, `${context.gitdir}/objects/${byte}`);
  return names.filter((name) => /^[0-9a-f]{38}$/u.test(name)).map((name) => byte + name);
}

/**
 * A directory's entries, none when it is missing. Any other failure, such as an entry whose name
 * is not UTF-8, ends the command: skipping the directory would print a prefix that may name
 * several objects.
 */
async function list(context: GitContext, path: string): Promise<readonly string[]> {
  try {
    return await context.fs.promises.readdir(path);
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return [];
    throw error;
  }
}

interface Packs {
  /** Each readable pack index's sorted object IDs. */
  readonly indexes: readonly (readonly string[])[];
  /** Whether the index of every pack native registers could be read. */
  readonly complete: boolean;
}

async function packIndexes(context: GitContext): Promise<Packs> {
  const directory = `${context.gitdir}/objects/pack`;
  const names = (await list(context, directory)).filter((name) => name.endsWith(".idx"));
  const cache = context.cache ?? {};
  const read = await Promise.all(
    names.map((name) => packIndexObjects(context.fs, cache, `${directory}/${name}`)),
  );
  // An index without its pack is no pack at all, so only a registered pack's refused index makes
  // the count incomplete.
  const indexes = read.filter((ids) => ids !== undefined && ids !== null);
  return { indexes, complete: !read.includes(undefined) };
}

/** The IDs in a sorted list that start with one fan-out byte. */
function byteRange(ids: readonly string[], byte: string) {
  return ids.slice(lowerBound(ids, byte), lowerBound(ids, nextByte(byte)));
}

function nextByte(byte: string) {
  const value = Number.parseInt(byte, 16) + 1;
  return value > 255 ? "g" : value.toString(16).padStart(2, "0");
}
