import { flattenFunctions, type FunctionEntry, type Report } from "./codequality-report.ts";

export interface DiffHunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
}

export interface ChangedFile {
  path: string;
  /** `replaced`: present on both sides without a usable line map (type change, or deleted then recreated untracked). */
  status: "modified" | "replaced" | "added" | "deleted" | "untracked";
  hunks?: DiffHunk[];
}

export interface FileChangeSummary {
  path: string;
  status: ChangedFile["status"];
  baseMeasured: boolean;
  currentMeasured: boolean;
  baseFunctions: number;
  currentFunctions: number;
}

export interface FunctionMatch {
  before: FunctionEntry;
  after: FunctionEntry;
  /**
   * `unchanged-declaration-line`: same kind and name at the declaration line the diff maps across.
   * `only-remaining-candidate`: the declaration line changed or moved, and this was the only
   * unpaired function of that kind and name under the matched parent on either side.
   */
  evidence: "unchanged-declaration-line" | "only-remaining-candidate";
}

export type UnmatchedReason =
  | "added-file"
  | "untracked-file"
  | "deleted-file"
  | "anonymous"
  | "ambiguous-name"
  | "unmatched-parent"
  | "no-counterpart"
  | "no-line-map";

export interface UnmatchedFunction {
  entry: FunctionEntry;
  reason: UnmatchedReason;
}

export interface ChangeSummary {
  files: FileChangeSummary[];
  matched: FunctionMatch[];
  currentOnly: UnmatchedFunction[];
  baseOnly: UnmatchedFunction[];
}

function hunkNumber(value: string | undefined, fallback: number): number {
  const parsed = value === undefined ? fallback : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error("Invalid diff hunk: expected a nonnegative safe integer");
  }
  return parsed;
}

function hunkOffset(start: number, count: number): number {
  if (count > 0 && start === 0) throw new Error("Invalid diff hunk: nonempty range starts at 0");
  const offset = count === 0 ? start : start - 1;
  if (!Number.isSafeInteger(offset + count)) throw new Error("Invalid diff hunk: range overflow");
  return offset;
}

/** Read the headers of a single file's zero-context Git diff; body text is not parsed. */
export function parseDiffHunks(text: string): DiffHunk[] {
  const hunks: DiffHunk[] = [];
  let oldEnd = 0;
  let newEnd = 0;
  let delta = 0;
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith("@@")) continue;
    // The section heading after the closing @@ is source text and may hold any character.
    const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: |$)/.exec(line);
    if (!match) throw new Error("Invalid diff hunk header");
    const hunk: DiffHunk = {
      oldStart: hunkNumber(match[1], 0),
      oldCount: hunkNumber(match[2], 1),
      newStart: hunkNumber(match[3], 0),
      newCount: hunkNumber(match[4], 1),
    };
    if (hunk.oldCount === 0 && hunk.newCount === 0) {
      throw new Error("Invalid diff hunk: empty ranges");
    }
    const oldOffset = hunkOffset(hunk.oldStart, hunk.oldCount);
    const newOffset = hunkOffset(hunk.newStart, hunk.newCount);
    if (oldOffset < oldEnd || newOffset < newEnd || newOffset - oldOffset !== delta) {
      throw new Error("Invalid diff hunk: inconsistent or overlapping ranges");
    }
    oldEnd = oldOffset + hunk.oldCount;
    newEnd = newOffset + hunk.newCount;
    delta += hunk.newCount - hunk.oldCount;
    hunks.push(hunk);
  }
  return hunks;
}

function unchangedLine(line: number, hunks: readonly DiffHunk[]): number | undefined {
  let delta = 0;
  for (const hunk of hunks) {
    if (hunk.oldCount === 0) {
      // An insertion follows oldStart; the line at that boundary has not moved.
      if (line <= hunk.oldStart) return line + delta;
    } else {
      if (line < hunk.oldStart) return line + delta;
      if (line < hunk.oldStart + hunk.oldCount) return undefined;
    }
    delta += hunk.newCount - hunk.oldCount;
  }
  return line + delta;
}

type FunctionIndex = Map<string, FunctionEntry[]>;

function indexFunctions(
  entries: readonly FunctionEntry[],
  key: (entry: FunctionEntry) => string,
): FunctionIndex {
  const index: FunctionIndex = new Map();
  for (const entry of entries) {
    const id = key(entry);
    const existing = index.get(id);
    if (existing) existing.push(entry);
    else index.set(id, [entry]);
  }
  return index;
}

function isAnonymous(name: string): boolean {
  return name === "" || (name.startsWith("<") && name.endsWith(">"));
}

function nameKey(entry: FunctionEntry, line?: number): string {
  return JSON.stringify([entry.kind, entry.name, line]);
}

type Parents = Map<FunctionEntry, FunctionEntry | undefined>;

/** flattenFunctions emits each file depth-first with parents before children. */
function parentsOf(entries: readonly FunctionEntry[]): Parents {
  const parents: Parents = new Map();
  const open: FunctionEntry[] = [];
  for (const entry of entries) {
    const depth = entry.ancestors.length;
    if (depth > open.length) throw new Error("Function entries are not in parent-first order");
    open.length = depth;
    parents.set(entry, open[depth - 1]);
    open.push(entry);
  }
  return parents;
}

type Siblings = Map<FunctionEntry | undefined, FunctionIndex>;

/** Children of each parent (undefined for top level), grouped by kind and name. */
function siblingsOf(entries: readonly FunctionEntry[], parents: Parents): Siblings {
  const children = new Map<FunctionEntry | undefined, FunctionEntry[]>();
  for (const entry of entries) {
    const parent = parents.get(entry);
    const existing = children.get(parent);
    if (existing) existing.push(entry);
    else children.set(parent, [entry]);
  }
  return new Map(
    Array.from(children, ([parent, group]) => [
      parent,
      indexFunctions(group, (entry) => nameKey(entry)),
    ]),
  );
}

class Pairing {
  readonly forward = new Map<FunctionEntry, FunctionMatch>();
  readonly backward = new Map<FunctionEntry, FunctionEntry>();

  pair(before: FunctionEntry, after: FunctionEntry, evidence: FunctionMatch["evidence"]): void {
    this.forward.set(before, { before, after, evidence });
    this.backward.set(after, before);
  }

  has(entry: FunctionEntry): boolean {
    return this.forward.has(entry) || this.backward.has(entry);
  }
}

/**
 * An unchanged line holds the same text, so functions of the same kind and name that start there
 * are the same functions, paired in source order. Parents need not match: wrapping or renaming an
 * enclosing function does not move the declaration.
 */
function pairAnchored(
  before: readonly FunctionEntry[],
  after: readonly FunctionEntry[],
  hunks: readonly DiffHunk[],
  pairing: Pairing,
): void {
  const current = indexFunctions(after, (entry) => nameKey(entry, entry.line));
  const mapped = new Map<FunctionEntry, number>();
  for (const entry of before) {
    const line = unchangedLine(entry.line, hunks);
    if (line !== undefined) mapped.set(entry, line);
  }
  const base = indexFunctions(Array.from(mapped.keys()), (entry) =>
    nameKey(entry, mapped.get(entry)),
  );
  for (const [key, group] of base) {
    const counterparts = current.get(key);
    if (counterparts?.length !== group.length) continue;
    group.forEach((entry, index) =>
      pairing.pair(entry, counterparts[index]!, "unchanged-declaration-line"),
    );
  }
}

function remaining(
  entries: readonly FunctionEntry[] | undefined,
  pairing: Pairing,
): FunctionEntry[] {
  return (entries ?? []).filter((entry) => !pairing.has(entry));
}

interface Side {
  parents: Parents;
  siblings: Siblings;
}

function side(entries: readonly FunctionEntry[]): Side {
  const parents = parentsOf(entries);
  return { parents, siblings: siblingsOf(entries, parents) };
}

/**
 * Pair a moved or re-declared function with the only unpaired function of the same kind and name
 * under the matched parent, when it is also the only one left on its own side.
 */
function pairRemaining(
  before: readonly FunctionEntry[],
  base: Side,
  current: Side,
  pairing: Pairing,
): void {
  for (const entry of before) {
    if (pairing.has(entry)) continue;
    const parent = base.parents.get(entry);
    const counterpart = parent && pairing.forward.get(parent)?.after;
    if (parent && !counterpart) continue;
    const key = nameKey(entry);
    const rivals = remaining(base.siblings.get(parent)?.get(key), pairing);
    const candidates = remaining(current.siblings.get(counterpart)?.get(key), pairing);
    if (rivals.length === 1 && candidates.length === 1) {
      pairing.pair(entry, candidates[0]!, "only-remaining-candidate");
    }
  }
}

function unmatchedReason(
  entry: FunctionEntry,
  own: Side,
  other: Side,
  counterpartOf: (entry: FunctionEntry) => FunctionEntry | undefined,
  pairing: Pairing,
): UnmatchedReason {
  const parent = own.parents.get(entry);
  const counterpart = parent && counterpartOf(parent);
  if (parent && !counterpart) return "unmatched-parent";
  const candidates = remaining(other.siblings.get(counterpart)?.get(nameKey(entry)), pairing);
  if (candidates.length === 0) return "no-counterpart";
  return isAnonymous(entry.name) ? "anonymous" : "ambiguous-name";
}

/**
 * Without a line map nothing pairs; a function of the same kind and name on the other side is
 * unanchored, not absent.
 */
function reportWithoutLineMap(
  before: readonly FunctionEntry[],
  after: readonly FunctionEntry[],
  summary: ChangeSummary,
): void {
  const baseNames = new Set(before.map((entry) => nameKey(entry)));
  const currentNames = new Set(after.map((entry) => nameKey(entry)));
  const reason = (entry: FunctionEntry, other: ReadonlySet<string>): UnmatchedReason =>
    other.has(nameKey(entry)) ? "no-line-map" : "no-counterpart";
  for (const entry of before) summary.baseOnly.push({ entry, reason: reason(entry, currentNames) });
  for (const entry of after) summary.currentOnly.push({ entry, reason: reason(entry, baseNames) });
}

function compareModifiedFile(
  before: readonly FunctionEntry[],
  after: readonly FunctionEntry[],
  hunks: readonly DiffHunk[] | undefined,
  summary: ChangeSummary,
): void {
  if (hunks === undefined) {
    reportWithoutLineMap(before, after, summary);
    return;
  }
  const base = side(before);
  const current = side(after);
  const pairing = new Pairing();
  pairAnchored(before, after, hunks, pairing);
  pairRemaining(before, base, current, pairing);

  const forward = (entry: FunctionEntry) => pairing.forward.get(entry)?.after;
  const backward = (entry: FunctionEntry) => pairing.backward.get(entry);
  for (const entry of before) {
    const match = pairing.forward.get(entry);
    if (match) {
      summary.matched.push(match);
      continue;
    }
    summary.baseOnly.push({
      entry,
      reason: unmatchedReason(entry, base, current, forward, pairing),
    });
  }
  for (const entry of after) {
    if (pairing.backward.has(entry)) continue;
    summary.currentOnly.push({
      entry,
      reason: unmatchedReason(entry, current, base, backward, pairing),
    });
  }
}

function normalizePath(path: string): string {
  return path.replace(/^(?:\.\/)+/, "");
}

/** Cover all functions in changed files; do not infer exact changed bodies from start lines. */
export function summarizeChanges(
  base: Report,
  current: Report,
  files: ChangedFile[],
): ChangeSummary {
  const summary: ChangeSummary = { files: [], matched: [], currentOnly: [], baseOnly: [] };
  const baseFunctions = indexFunctions(flattenFunctions(base), (entry) => entry.path);
  const currentFunctions = indexFunctions(flattenFunctions(current), (entry) => entry.path);
  const basePaths = new Set(base.files.map((file) => normalizePath(file.path)));
  const currentPaths = new Set(current.files.map((file) => normalizePath(file.path)));
  const seen = new Set<string>();
  for (const file of files) {
    const path = normalizePath(file.path);
    if (seen.has(path)) throw new Error(`Duplicate changed file: ${path}`);
    seen.add(path);
    const before = baseFunctions.get(path) ?? [];
    const after = currentFunctions.get(path) ?? [];
    summary.files.push({
      path,
      status: file.status,
      baseMeasured: basePaths.has(path),
      currentMeasured: currentPaths.has(path),
      baseFunctions: before.length,
      currentFunctions: after.length,
    });
    if (file.status === "modified" || file.status === "replaced") {
      compareModifiedFile(before, after, file.hunks, summary);
      continue;
    }
    for (const entry of before) {
      summary.baseOnly.push({
        entry,
        reason: file.status === "deleted" ? "deleted-file" : "no-counterpart",
      });
    }
    for (const entry of after) {
      let reason: UnmatchedReason = "no-counterpart";
      if (file.status === "added") reason = "added-file";
      if (file.status === "untracked") reason = "untracked-file";
      summary.currentOnly.push({ entry, reason });
    }
  }
  return summary;
}
