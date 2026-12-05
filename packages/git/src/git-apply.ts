import { diffArrays } from "diff";

/** A file's bytes and object ID, as `git apply --cached` reads them from the index. */
export interface Blob {
  readonly oid: string;
  readonly bytes: Uint8Array;
}

/**
 * Native `git apply --cached`'s verdict on the patch `git diff-tree --binary` makes from `before`
 * to `after` (undefined for a deletion), applied to `current`, the index's content at `path`.
 * Returns native's errors, ending with `<path>: patch does not apply`, or "" when it applies.
 *
 * Git 2.56.0 `apply.c`: a binary patch, made where either side holds a NUL in its first 8000
 * bytes (`buffer_is_binary`), applies only to the very blob it was made from (`apply_binary`).
 * A text patch's hunks, three lines of context each, apply in order with no fuzz: `find_pos`
 * tries each hunk's whole preimage at its line, then one line after, one before, and so on, on
 * lines no earlier hunk wrote, and a hunk starting at the first line, or with no trailing
 * context, matches only there (`match_fragment`). A deletion must leave nothing (`apply_data`).
 * The hunks come from jsdiff's Myers diff, not xdiff's, so where a diff has several equally short
 * forms, such as an edit among repeated lines, the context may differ from native's.
 */
export function cachedPatchFailure(path: string, before: Blob, after: Blob | undefined, current: Blob) {
  const reason = applyFailure(path, before, after, current);
  return reason && `${reason}error: ${path}: patch does not apply\n`;
}

function applyFailure(path: string, before: Blob, after: Blob | undefined, current: Blob) {
  if (binary(before.bytes) || (after !== undefined && binary(after.bytes))) {
    if (current.oid === before.oid) return "";
    return `error: the patch applies to '${path}' (${current.oid}), which does not match the current contents.\n`;
  }
  const image: ImageLine[] = lines(current.bytes).map((text) => ({ text, patched: false }));
  for (const hunk of hunks(lines(before.bytes), after ? lines(after.bytes) : [])) {
    const at = findPosition(image, hunk);
    if (at < 0) return `error: patch failed: ${path}:${hunk.oldPos}\n`;
    image.splice(at, hunk.pre.length, ...hunk.post.map((text) => ({ text, patched: true })));
  }
  if (!after && image.length) return "error: removal patch leaves file contents\n";
  return "";
}

interface ImageLine {
  readonly text: string;
  /** Written by an earlier hunk, which no later hunk may match. */
  readonly patched: boolean;
}

interface Hunk {
  readonly pre: readonly string[];
  readonly post: readonly string[];
  /** The `@@ -<oldPos>` and `+<newPos>` line numbers: the first line, or the one before an empty range. */
  readonly oldPos: number;
  readonly newPos: number;
  readonly trailing: number;
}

const CONTEXT = 3;
const BINARY_PROBE = 8000;

function binary(bytes: Uint8Array) {
  return bytes.subarray(0, BINARY_PROBE).includes(0);
}

/** The lines of `bytes`, each with its newline, one byte to a character so equal lines are equal bytes. */
function lines(bytes: Uint8Array) {
  let text = "";
  for (let at = 0; at < bytes.length; at += 0x8000)
    text += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return text.match(/[^\n]*\n|[^\n]+$/gu) ?? [];
}

/** A run of removed and added lines: old lines `[oldStart, oldEnd)` become new lines `[newStart, newEnd)`. */
interface Region {
  oldStart: number;
  oldEnd: number;
  newStart: number;
  newEnd: number;
}

/** The unified diff's hunks, as xdiff groups them: changes at most twice the context apart share one. */
function hunks(old: readonly string[], next: readonly string[]) {
  const groups: Region[][] = [];
  for (const region of regions(old, next)) {
    const group = groups.at(-1);
    const last = group?.at(-1);
    if (group && last && region.oldStart - last.oldEnd <= 2 * CONTEXT) group.push(region);
    else groups.push([region]);
  }
  return groups.map((group) => hunk(old, next, group[0]!, group.at(-1)!));
}

function hunk(old: readonly string[], next: readonly string[], first: Region, last: Region): Hunk {
  const oldFrom = Math.max(0, first.oldStart - CONTEXT);
  const newFrom = first.newStart - (first.oldStart - oldFrom);
  const oldTo = Math.min(old.length, last.oldEnd + CONTEXT);
  const newTo = last.newEnd + (oldTo - last.oldEnd);
  const pre = old.slice(oldFrom, oldTo);
  const post = next.slice(newFrom, newTo);
  return {
    pre,
    post,
    oldPos: pre.length ? oldFrom + 1 : oldFrom,
    newPos: post.length ? newFrom + 1 : newFrom,
    trailing: oldTo - last.oldEnd,
  };
}

function regions(old: readonly string[], next: readonly string[]) {
  const found: Region[] = [];
  let oldAt = 0;
  let newAt = 0;
  for (const { value, added, removed } of diffArrays(Array.from(old), Array.from(next))) {
    if (!added && !removed) {
      oldAt += value.length;
      newAt += value.length;
      continue;
    }
    const open = found.at(-1);
    const region = open && open.oldEnd === oldAt && open.newEnd === newAt ? open : undefined;
    const current = region ?? { oldStart: oldAt, oldEnd: oldAt, newStart: newAt, newEnd: newAt };
    if (!region) found.push(current);
    if (removed) oldAt += value.length;
    else newAt += value.length;
    current.oldEnd = oldAt;
    current.newEnd = newAt;
  }
  return found;
}

/** Where native's `find_pos` places `hunk` in `image`, or -1. */
function findPosition(image: readonly ImageLine[], hunk: Hunk) {
  const beginning = hunk.oldPos <= 1;
  const end = hunk.trailing === 0;
  const line = startLine(image.length, hunk, beginning, end);
  for (const at of searchOrder(line, image.length))
    if (matches(image, hunk.pre, at, beginning, end)) return at;
  return -1;
}

function startLine(size: number, hunk: Hunk, beginning: boolean, end: boolean) {
  if (beginning) return 0;
  const line = end ? size - hunk.pre.length : Math.max(0, hunk.newPos - 1);
  return line < 0 || line > size ? size : line;
}

/** `line`, then one line after, one before, two after and so on, within `[0, size]`. */
function* searchOrder(line: number, size: number) {
  yield line;
  let backwards = line;
  let forwards = line;
  for (let step = 0; backwards > 0 || forwards < size; step++) {
    if (forwards === size || (step % 2 === 1 && backwards > 0)) yield --backwards;
    else yield ++forwards;
  }
}

function matches(image: readonly ImageLine[], pre: readonly string[], at: number, beginning: boolean, end: boolean) {
  if (at + pre.length > image.length) return false;
  if (end && at + pre.length !== image.length) return false;
  if (beginning && at !== 0) return false;
  return pre.every((text, offset) => {
    const line = image[at + offset]!;
    return !line.patched && line.text === text;
  });
}
