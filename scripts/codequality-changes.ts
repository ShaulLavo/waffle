import {
  compareOwners,
  ownerScriptKind,
  SourceOwners,
  type OwnerVerdict,
} from "./codequality-owners.ts";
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
  /** Both revisions' text, read for TypeScript and JavaScript files that have a line map. */
  sources?: { base: string; current: string };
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
   * Same kind and name under matched parents and in the same class, object or namespace, declared
   * on a line the diff leaves unchanged.
   */
  evidence: "unchanged-declaration-line";
}

export type UnmatchedReason =
  | "added-file"
  | "untracked-file"
  | "deleted-file"
  | "anonymous"
  | "ambiguous-name"
  | "changed-declaration"
  | "unmatched-parent"
  | "unmatched-owner"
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

interface LineRange {
  start: number;
  count: number;
}

/** Index of the first range that does not end before the line; ranges are ordered and disjoint. */
function firstUnpassed(line: number, ranges: readonly LineRange[]): number {
  let low = 0;
  let high = ranges.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    const { start, count } = ranges[middle]!;
    // An empty range sits after line `start`; that boundary line has not moved.
    const after = start + Math.max(count, 1);
    if (after <= line) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** Locates declaration lines against one file's ordered hunks in logarithmic time. */
class LineMap {
  private readonly base: LineRange[];
  private readonly current: LineRange[];
  /** Line shift accumulated before each hunk, plus the total after the last. */
  private readonly shifts: number[] = [0];

  constructor(hunks: readonly DiffHunk[]) {
    this.base = hunks.map((hunk) => ({ start: hunk.oldStart, count: hunk.oldCount }));
    this.current = hunks.map((hunk) => ({ start: hunk.newStart, count: hunk.newCount }));
    for (const hunk of hunks) {
      this.shifts.push(this.shifts.at(-1)! + hunk.newCount - hunk.oldCount);
    }
  }

  /** The current line of an unchanged base line, or undefined inside a changed hunk. */
  unchanged(line: number): number | undefined {
    if (LineMap.hunkIn(line, this.base) !== undefined) return undefined;
    return line + this.shifts[firstUnpassed(line, this.base)]!;
  }

  hunk(line: number, side: "base" | "current"): number | undefined {
    return LineMap.hunkIn(line, side === "base" ? this.base : this.current);
  }

  private static hunkIn(line: number, ranges: readonly LineRange[]): number | undefined {
    const index = firstUnpassed(line, ranges);
    const range = ranges[index];
    if (range === undefined || range.count === 0 || line < range.start) return undefined;
    return index;
  }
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

function nameKey(entry: FunctionEntry): string {
  return JSON.stringify([entry.kind, entry.name]);
}

type Children = Map<FunctionEntry | undefined, FunctionEntry[]>;

/** flattenFunctions emits each file depth-first with parents before children. */
function childrenOf(entries: readonly FunctionEntry[]): Children {
  const children: Children = new Map();
  const open: FunctionEntry[] = [];
  for (const entry of entries) {
    const depth = entry.ancestors.length;
    if (depth > open.length) throw new Error("Function entries are not in parent-first order");
    open.length = depth;
    const parent = open[depth - 1];
    const siblings = children.get(parent);
    if (siblings) siblings.push(entry);
    else children.set(parent, [entry]);
    open.push(entry);
  }
  return children;
}

/**
 * Where a declaration sits relative to the diff: on an unchanged line (keyed by its current line
 * number), or inside a changed hunk.
 */
function place(line: number | undefined, hunk: number | undefined): string {
  return line === undefined ? `hunk:${hunk}` : `line:${line}`;
}

interface Bucket {
  base: FunctionEntry[];
  current: FunctionEntry[];
  changed: boolean;
}

/**
 * Why a bucket's functions did not pair. A same-kind, same-name function in the same changed hunk
 * is reported, not paired: cccc omits the class, object or impl that owns a member, so a changed
 * declaration cannot be told apart from a removal in one owner and an addition in another.
 */
function unmatchedReason(
  entry: FunctionEntry,
  others: readonly FunctionEntry[],
  changed: boolean,
): UnmatchedReason {
  if (others.length === 0) return "no-counterpart";
  if (changed) return "changed-declaration";
  return isAnonymous(entry.name) ? "anonymous" : "ambiguous-name";
}

interface FileOwners {
  base: SourceOwners;
  current: SourceOwners;
}

function readFileOwners(path: string, sources: ChangedFile["sources"]): FileOwners | undefined {
  const kind = ownerScriptKind(path);
  if (sources === undefined || kind === undefined) return undefined;
  return {
    base: new SourceOwners(path, sources.base, kind),
    current: new SourceOwners(path, sources.current, kind),
  };
}

/** Names declared more than once on either side of one file. */
function repeatedNames(before: readonly FunctionEntry[], after: readonly FunctionEntry[]) {
  const repeated = new Set<string>();
  for (const side of [before, after]) {
    const seen = new Set<string>();
    for (const { name } of side) {
      if (seen.has(name)) repeated.add(name);
      seen.add(name);
    }
  }
  return repeated;
}

function lineKey({ line, name }: FunctionEntry): string {
  return JSON.stringify([line, name]);
}

/** How many functions of each name cccc reports on each line. */
function reportsPerLine(entries: readonly FunctionEntry[]): Map<string, number> {
  const reports = new Map<string, number>();
  for (const entry of entries) {
    const key = lineKey(entry);
    reports.set(key, (reports.get(key) ?? 0) + 1);
  }
  return reports;
}

class FileMatcher {
  readonly matched: FunctionMatch[] = [];
  readonly baseOnly: UnmatchedFunction[] = [];
  readonly currentOnly: UnmatchedFunction[] = [];
  private readonly base: Children;
  private readonly current: Children;
  private readonly repeated: Set<string>;
  private readonly baseReports: Map<string, number>;
  private readonly currentReports: Map<string, number>;

  constructor(
    before: readonly FunctionEntry[],
    after: readonly FunctionEntry[],
    private readonly lines: LineMap,
    private readonly owners: FileOwners | undefined,
  ) {
    this.base = childrenOf(before);
    this.current = childrenOf(after);
    this.repeated = repeatedNames(before, after);
    this.baseReports = reportsPerLine(before);
    this.currentReports = reportsPerLine(after);
  }

  /** Match siblings under an already-matched pair of parents, then descend into each pair. */
  matchChildren(baseParent?: FunctionEntry, currentParent?: FunctionEntry): void {
    const buckets = new Map<string, Bucket>();
    const bucket = (entry: FunctionEntry, key: string) => {
      const id = JSON.stringify([entry.kind, entry.name, key]);
      const found = buckets.get(id) ?? { base: [], current: [], changed: key.startsWith("hunk:") };
      buckets.set(id, found);
      return found;
    };
    for (const entry of this.base.get(baseParent) ?? []) {
      const line = this.lines.unchanged(entry.line);
      bucket(entry, place(line, this.lines.hunk(entry.line, "base"))).base.push(entry);
    }
    for (const entry of this.current.get(currentParent) ?? []) {
      const hunk = this.lines.hunk(entry.line, "current");
      bucket(entry, place(hunk === undefined ? entry.line : undefined, hunk)).current.push(entry);
    }
    for (const found of buckets.values()) this.settle(found);
  }

  /** An unchanged line holds the same text, so its functions pair in source order. */
  private settle({ base, current, changed }: Bucket): void {
    if (!changed && base.length === current.length) {
      base.forEach((before, index) => this.pairOwned(before, current[index]!));
      return;
    }
    for (const entry of base) this.unmatchedBase(entry, unmatchedReason(entry, current, changed));
    for (const entry of current) {
      this.unmatchedCurrent(entry, unmatchedReason(entry, base, changed));
    }
  }

  /**
   * Git can keep a member's line while rewriting the class around it, so an unchanged line does not
   * prove the owner. A proven different owner never pairs; an unproven one pairs only a name that
   * appears once in the file on each side.
   */
  private pairOwned(before: FunctionEntry, after: FunctionEntry): void {
    const verdict = this.ownerVerdict(before, after);
    if (verdict === "same" || (verdict === "unproven" && !this.repeated.has(before.name))) {
      this.pair(before, after);
      return;
    }
    this.unmatchedBase(before, "unmatched-owner");
    this.unmatchedCurrent(after, "unmatched-owner");
  }

  private ownerVerdict(before: FunctionEntry, after: FunctionEntry): OwnerVerdict {
    if (this.owners === undefined) return "unproven";
    const { base, current } = this.owners;
    const beforeOwners = base.at(before.line, before.name, this.baseReports.get(lineKey(before))!);
    const afterOwners = current.at(
      after.line,
      after.name,
      this.currentReports.get(lineKey(after))!,
    );
    if (beforeOwners === undefined || afterOwners === undefined) return "unproven";
    return compareOwners(beforeOwners, afterOwners, base, current, (line) =>
      this.lines.unchanged(line),
    );
  }

  private pair(before: FunctionEntry, after: FunctionEntry): void {
    this.matched.push({ before, after, evidence: "unchanged-declaration-line" });
    this.matchChildren(before, after);
  }

  private unmatchedBase(entry: FunctionEntry, reason: UnmatchedReason): void {
    this.baseOnly.push({ entry, reason });
    for (const child of this.base.get(entry) ?? []) this.unmatchedBase(child, "unmatched-parent");
  }

  private unmatchedCurrent(entry: FunctionEntry, reason: UnmatchedReason): void {
    this.currentOnly.push({ entry, reason });
    for (const child of this.current.get(entry) ?? []) {
      this.unmatchedCurrent(child, "unmatched-parent");
    }
  }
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
  const baseNames = new Set(before.map(nameKey));
  const currentNames = new Set(after.map(nameKey));
  const reason = (entry: FunctionEntry, other: ReadonlySet<string>): UnmatchedReason =>
    other.has(nameKey(entry)) ? "no-line-map" : "no-counterpart";
  for (const entry of before) summary.baseOnly.push({ entry, reason: reason(entry, currentNames) });
  for (const entry of after) summary.currentOnly.push({ entry, reason: reason(entry, baseNames) });
}

/** Report each side in source order, whatever order the tree walk settled them in. */
function inSourceOrder<T>(
  entries: readonly FunctionEntry[],
  items: readonly T[],
  entryOf: (item: T) => FunctionEntry,
): T[] {
  const order = new Map(entries.map((entry, index) => [entry, index]));
  return items.toSorted((left, right) => order.get(entryOf(left))! - order.get(entryOf(right))!);
}

function compareModifiedFile(
  path: string,
  before: readonly FunctionEntry[],
  after: readonly FunctionEntry[],
  file: ChangedFile,
  summary: ChangeSummary,
): void {
  if (file.hunks === undefined) {
    reportWithoutLineMap(before, after, summary);
    return;
  }
  const owners = readFileOwners(path, file.sources);
  const matcher = new FileMatcher(before, after, new LineMap(file.hunks), owners);
  matcher.matchChildren();
  summary.matched.push(...inSourceOrder(before, matcher.matched, (match) => match.before));
  summary.baseOnly.push(...inSourceOrder(before, matcher.baseOnly, (item) => item.entry));
  summary.currentOnly.push(...inSourceOrder(after, matcher.currentOnly, (item) => item.entry));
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
      compareModifiedFile(path, before, after, file, summary);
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
