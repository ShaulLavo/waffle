import { diffLines, type Change } from "./git-xdiff";

/** A file's bytes and object ID, as `git apply --cached` reads them from the index. */
export interface Blob {
  readonly oid: string;
  readonly bytes: Uint8Array;
}

/**
 * Native `git apply --cached`'s verdict on the patch `git diff-tree --binary` makes from `before`
 * to `after` (undefined for a deletion), applied to `current`, the index's content at `path`.
 * `binary` is what the path's `diff` attribute declares, undefined to look at the bytes.
 * Returns native's errors, ending with `<path>: patch does not apply`, or "" when it applies.
 *
 * Git 2.56.0: `diff-tree` writes a binary patch where the attribute says so, or where either side
 * holds a NUL in its first 8000 bytes (`diff_filespec_is_binary`), and `apply.c` applies it only
 * to the very blob it was made from (`apply_binary`). A text patch's hunks are xdiff's, three
 * lines of context each (`git-xdiff.ts`), and apply in order with no fuzz: `find_pos` tries each
 * hunk's whole preimage at its line, then one line after, one before, and so on, on lines no
 * earlier hunk wrote, and a hunk starting at the first line, or with no trailing context, matches
 * only there (`match_fragment`). A deletion must leave nothing (`apply_data`).
 */
export function cachedPatchFailure(path: string, before: Blob, after: Blob | undefined, current: Blob, binary?: boolean) {
  const reason = applyFailure(path, before, after, current, binary);
  return reason && `${reason}error: ${path}: patch does not apply\n`;
}

function applyFailure(path: string, before: Blob, after: Blob | undefined, current: Blob, declared?: boolean) {
  if (declared ?? (holdsNul(before.bytes) || (after !== undefined && holdsNul(after.bytes)))) {
    if (current.oid === before.oid) return "";
    return `error: the patch applies to '${path}' (${current.oid}), which does not match the current contents.\n`;
  }
  let image: ImageLine[] = lines(current.bytes).map((text) => ({ text, patched: false }));
  for (const hunk of hunks(lines(before.bytes), after ? lines(after.bytes) : [])) {
    const at = findPosition(image, hunk);
    if (at < 0) return `error: patch failed: ${path}:${hunk.oldPos}\n`;
    const written = hunk.post.map((text) => ({ text, patched: true }));
    image = image.slice(0, at).concat(written, image.slice(at + hunk.pre.length));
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

/** `buffer_is_binary`. */
function holdsNul(bytes: Uint8Array) {
  return bytes.subarray(0, BINARY_PROBE).includes(0);
}

/** The lines of `bytes`, each with its newline, one byte to a character so equal lines are equal bytes. */
function lines(bytes: Uint8Array) {
  let text = "";
  for (let at = 0; at < bytes.length; at += 0x8000)
    text += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return text.match(/[^\n]*\n|[^\n]+$/gu) ?? [];
}

/** The unified diff's hunks, as `xdl_emit_diff` groups them: changes at most twice the context apart share one. */
function hunks(old: readonly string[], next: readonly string[]) {
  const groups: Change[][] = [];
  for (const change of diffLines(old, next)) {
    const group = groups.at(-1);
    const last = group?.at(-1);
    if (group && last && change.i1 - (last.i1 + last.chg1) <= 2 * CONTEXT) group.push(change);
    else groups.push([change]);
  }
  return groups.map((group) => hunk(old, next, group[0]!, group.at(-1)!));
}

function hunk(old: readonly string[], next: readonly string[], first: Change, last: Change): Hunk {
  const oldFrom = Math.max(0, first.i1 - CONTEXT);
  const newFrom = Math.max(0, first.i2 - CONTEXT);
  const trailing = Math.min(CONTEXT, old.length - (last.i1 + last.chg1), next.length - (last.i2 + last.chg2));
  const pre = old.slice(oldFrom, last.i1 + last.chg1 + trailing);
  const post = next.slice(newFrom, last.i2 + last.chg2 + trailing);
  return {
    pre,
    post,
    oldPos: pre.length ? oldFrom + 1 : oldFrom,
    newPos: post.length ? newFrom + 1 : newFrom,
    trailing,
  };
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
