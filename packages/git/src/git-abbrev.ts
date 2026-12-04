import * as git from "#isomorphic-git";
import { GitFailure, type GitContext } from "./git-context";

/**
 * The abbreviation length native `DEFAULT_ABBREV` gives: `core.abbrev`, or `no` for full object
 * IDs. Unset, native's automatic length is 7 below 16384 objects; Waffle uses 7.
 */
export async function defaultAbbrev(context: GitContext): Promise<number> {
  const value: unknown = await git.getConfig({ ...context, path: "core.abbrev" });
  if (value === undefined) return 7;
  if (typeof value !== "string") throw unsupportedAbbrev();
  if (/^(?:no|false|off)$/iu.test(value)) return 40;
  const length = /^\d+$/u.test(value) ? Number(value) : 0;
  if (length < 4 || length > 40) throw unsupportedAbbrev();
  return length;
}

function unsupportedAbbrev() {
  return new GitFailure("Waffle supports only numeric core.abbrev (4..40) or no", 129);
}

/** Abbreviates object IDs for one command. */
export type Abbreviate = (oid: string, minimum: number) => Promise<string>;

/**
 * The shortest prefix of an object ID, at least `minimum` long, that names only that object, as
 * native `repo_find_unique_abbrev` finds it. Two IDs that share four or more hexadecimal digits
 * share their first byte, so a lookup needs only the objects under that byte: one loose fan-out
 * directory and that byte's range of each pack index. Each is read once per command, and the
 * pack indexes only when the first lookup needs them. A pack whose index cannot be read is
 * skipped, as native `open_pack_index` skips it.
 */
export function abbreviator(context: GitContext): Abbreviate {
  const fanouts = new Map<string, Promise<readonly string[]>>();
  let packs: Promise<readonly PackIndex[]> | undefined;
  return async (oid, minimum) => {
    const byte = oid.slice(0, 2);
    let objects = fanouts.get(byte);
    if (!objects) {
      packs ??= packIndexes(context);
      objects = objectsUnder(context, byte, packs);
      fanouts.set(byte, objects);
    }
    return unique(await objects, oid, minimum);
  };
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
  packs: Promise<readonly PackIndex[]>,
): Promise<readonly string[]> {
  const loose = await looseObjects(context, byte);
  const packed = (await packs).flatMap((pack) => packRange(pack, Number.parseInt(byte, 16)));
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

interface PackIndex {
  readonly bytes: Uint8Array;
  readonly view: DataView;
  /** Where the 256-entry fan-out table starts. */
  readonly fanout: number;
  /** Where the first object ID starts, and the distance between two. */
  readonly first: number;
  readonly stride: number;
}

async function packIndexes(context: GitContext): Promise<readonly PackIndex[]> {
  const directory = `${context.gitdir}/objects/pack`;
  const names = await list(context, directory);
  const indexes = await Promise.all(
    names
      .filter((name) => name.endsWith(".idx"))
      .map((name) => readPackIndex(context, `${directory}/${name}`)),
  );
  return indexes.filter((index) => index !== undefined);
}

async function readPackIndex(context: GitContext, path: string) {
  const bytes = await context.fs.promises.readFile(path).catch(() => undefined);
  if (!(bytes instanceof Uint8Array)) return undefined;
  return parsePackIndex(bytes);
}

const PACK_INDEX_SIGNATURE = 0xff744f63;

/**
 * A version 1 or 2 pack index, checked as native `check_packed_git_idx` checks it: the version,
 * a fan-out table that never decreases, and a size that holds every entry and both checksums.
 * Anything else is unreadable.
 */
function parsePackIndex(bytes: Uint8Array): PackIndex | undefined {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const versioned = bytes.length >= 8 && view.getUint32(0) === PACK_INDEX_SIGNATURE;
  if (versioned && view.getUint32(4) !== 2) return undefined;
  const fanout = versioned ? 8 : 0;
  if (bytes.length < fanout + 1024) return undefined;
  if (!monotonic(view, fanout)) return undefined;
  const count = view.getUint32(fanout + 1020);
  // Version 2: names, CRCs and 4-byte offsets in separate tables; version 1: offset then name.
  const entries = versioned ? count * 28 : count * 24;
  if (bytes.length < fanout + 1024 + entries + 40) return undefined;
  const first = versioned ? fanout + 1024 : fanout + 1028;
  return { bytes, view, fanout, first, stride: versioned ? 20 : 24 };
}

function monotonic(view: DataView, fanout: number) {
  for (let byte = 1; byte < 256; byte++)
    if (view.getUint32(fanout + 4 * byte) < view.getUint32(fanout + 4 * (byte - 1))) return false;
  return true;
}

function packRange(pack: PackIndex, byte: number) {
  const start = byte === 0 ? 0 : pack.view.getUint32(pack.fanout + 4 * (byte - 1));
  const end = pack.view.getUint32(pack.fanout + 4 * byte);
  return Array.from({ length: end - start }, (_, entry) => {
    const offset = pack.first + (start + entry) * pack.stride;
    return hex(pack.bytes.subarray(offset, offset + 20));
  });
}

const HEX = Array.from({ length: 256 }, (_, byte) => byte.toString(16).padStart(2, "0"));

function hex(bytes: Uint8Array) {
  let text = "";
  for (const byte of bytes) text += HEX[byte];
  return text;
}
