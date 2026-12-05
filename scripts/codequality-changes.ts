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
  evidence: "unique-name-and-unchanged-start-line";
}

export type UnmatchedReason =
  | "added-file"
  | "untracked-file"
  | "deleted-file"
  | "anonymous"
  | "ambiguous-name"
  | "ambiguous-parent"
  | "changed-declaration"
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

function identity(entry: FunctionEntry): string {
  return JSON.stringify(entry.ancestors.concat(entry).map(({ name, kind }) => [kind, name]));
}

function indexFunctions(
  entries: FunctionEntry[],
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

function identityReason(
  entry: FunctionEntry,
  own: FunctionIndex,
  other: FunctionIndex,
): UnmatchedReason | undefined {
  if (isAnonymous(entry.name)) return "anonymous";
  if (entry.ancestors.some((ancestor) => isAnonymous(ancestor.name))) return "ambiguous-parent";
  const key = identity(entry);
  if ((own.get(key)?.length ?? 0) > 1 || (other.get(key)?.length ?? 0) > 1) return "ambiguous-name";
  if (!other.has(key)) return "no-counterpart";
  return undefined;
}

function parentsMatched(
  before: FunctionEntry,
  after: FunctionEntry,
  matches: Map<string, FunctionMatch>,
): boolean {
  const chain: Array<[string, string]> = [];
  for (const [index, ancestor] of before.ancestors.entries()) {
    chain.push([ancestor.kind, ancestor.name]);
    const match = matches.get(JSON.stringify(chain));
    if (match?.before.line !== ancestor.line || match.after.line !== after.ancestors[index]?.line) {
      return false;
    }
  }
  return true;
}

function anchorReason(
  entry: FunctionEntry,
  counterpart: FunctionEntry | undefined,
  hunks: readonly DiffHunk[] | undefined,
  matches: Map<string, FunctionMatch>,
): UnmatchedReason | undefined {
  if (!counterpart) return undefined;
  if (!parentsMatched(entry, counterpart, matches)) return "ambiguous-parent";
  if (hunks === undefined) return "no-line-map";
  if (unchangedLine(entry.line, hunks) !== counterpart.line) return "changed-declaration";
  return undefined;
}

function compareModifiedFile(
  before: FunctionEntry[],
  after: FunctionEntry[],
  hunks: DiffHunk[] | undefined,
  summary: ChangeSummary,
): void {
  const baseIndex = indexFunctions(before, identity);
  const currentIndex = indexFunctions(after, identity);
  const matches = new Map<string, FunctionMatch>();
  const reasons = new Map<string, UnmatchedReason>();

  // flattenFunctions visits parents first, so a child cannot outlive a failed parent match.
  for (const entry of before) {
    const key = identity(entry);
    const counterpart = currentIndex.get(key)?.[0];
    const reason =
      identityReason(entry, baseIndex, currentIndex) ??
      anchorReason(entry, counterpart, hunks, matches);
    if (reason) {
      reasons.set(key, reason);
      continue;
    }
    if (!counterpart) continue;
    matches.set(key, {
      before: entry,
      after: counterpart,
      evidence: "unique-name-and-unchanged-start-line",
    });
  }

  summary.matched.push(...matches.values());
  for (const entry of before) {
    const key = identity(entry);
    if (!matches.has(key)) {
      summary.baseOnly.push({ entry, reason: reasons.get(key) ?? "no-counterpart" });
    }
  }
  for (const entry of after) {
    const key = identity(entry);
    if (!matches.has(key)) {
      summary.currentOnly.push({
        entry,
        reason:
          reasons.get(key) ?? identityReason(entry, currentIndex, baseIndex) ?? "no-counterpart",
      });
    }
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
