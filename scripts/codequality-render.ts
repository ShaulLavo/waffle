import { classifyPath, summarizeBreakdowns, type BreakdownGroup } from "./codequality-breakdown.ts";
import type { ChangeSummary, FunctionMatch, UnmatchedFunction } from "./codequality-changes.ts";
import type { SourceContext } from "./codequality-git.ts";
import { flattenFunctions, type FunctionEntry, type Report } from "./codequality-report.ts";

export interface Comparison {
  base: Report;
  changes: ChangeSummary;
  sources: SourceContext;
}

function escapeCell(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("|", "&#124;")
    .replace(/[\r\n]/g, " ")
    .replace(/([\\`*_[\]])/g, "\\$1");
}

function signed(value: number): string {
  return value > 0 ? `+${value}` : String(value);
}

function scoreChange(before: number, after: number): string {
  return `${before} → ${after} (${signed(after - before)})`;
}

function location(
  entry: FunctionEntry,
  sources?: SourceContext,
  side: "base" | "current" = "current",
): string {
  const label = escapeCell(`${entry.path}:${entry.line}`);
  const revision = side === "base" ? sources?.baseRevision : sources?.currentRevision;
  if (!sources?.repositoryUrl || !revision) return label;
  const path = entry.path
    .split("/")
    .map((part) =>
      encodeURIComponent(part).replace(
        /[!'()*]/g,
        (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
      ),
    )
    .join("/");
  return `[${label}](${sources.repositoryUrl}/blob/${revision}/${path}#L${entry.line})`;
}

function context(entry: FunctionEntry): string {
  const classification = classifyPath(entry.path);
  return `${classification.area} / ${classification.language}`;
}

function functionName(entry: FunctionEntry): string {
  return escapeCell(
    entry.ancestors
      .map((ancestor) => ancestor.name)
      .concat(entry.name)
      .join(" / "),
  );
}

function compareEntries(left: FunctionEntry, right: FunctionEntry): number {
  if (left.cognitive !== right.cognitive) return right.cognitive - left.cognitive;
  if (left.path !== right.path) return left.path < right.path ? -1 : 1;
  if (left.line !== right.line) return left.line - right.line;
  return left.name < right.name ? -1 : Number(left.name > right.name);
}

function compareMatches(left: FunctionMatch, right: FunctionMatch): number {
  const leftCognitive = left.after.cognitive - left.before.cognitive;
  const rightCognitive = right.after.cognitive - right.before.cognitive;
  const leftCyclomatic = left.after.cyclomatic - left.before.cyclomatic;
  const rightCyclomatic = right.after.cyclomatic - right.before.cyclomatic;
  const leftIncreased = Number(leftCognitive > 0 || leftCyclomatic > 0);
  const rightIncreased = Number(rightCognitive > 0 || rightCyclomatic > 0);
  return (
    rightIncreased - leftIncreased ||
    rightCognitive - leftCognitive ||
    rightCyclomatic - leftCyclomatic ||
    compareEntries(left.after, right.after)
  );
}

function table(lines: string[], headers: string[], rows: string[], limit: number): void {
  lines.push("", `| ${headers.join(" | ")} |`, `| ${headers.map(() => "---").join(" | ")} |`);
  for (const row of rows.slice(0, limit)) lines.push(row);
  if (rows.length > limit) {
    lines.push(
      "",
      `Showing ${limit} of ${rows.length} rows. Save complete tables with \`--report-dir <directory>\`; CI uploads the full Markdown and JSON as the \`codequality-report\` artifact.`,
    );
  }
  if (rows.length === 0) lines.push("", "None.");
  lines.push("");
}

function matchedFunctions(lines: string[], comparison: Comparison, limit: number): void {
  const entries = comparison.changes.matched.toSorted(compareMatches);
  lines.push(`### Matched functions (${entries.length})`);
  const rows = entries.map(
    ({ before, after, evidence, withinHunkMatch }) =>
      `| ${functionName(after)} | ${escapeCell(after.kind)} | ${context(after)} | ${location(before, comparison.sources, "base")} | ${location(after, comparison.sources)} | ${scoreChange(before.cognitive, after.cognitive)} | ${scoreChange(before.cyclomatic, after.cyclomatic)} | ${evidence}${withinHunkMatch ? " (enclosing pair by hunk)" : ""} |`,
  );
  table(
    lines,
    [
      "Function",
      "Kind",
      "Area / language",
      "Base source",
      "Current source",
      "Cognitive",
      "Cyclomatic",
      "Matched by",
    ],
    rows,
    limit,
  );
}

function unmatchedFunctions(
  lines: string[],
  title: string,
  entries: UnmatchedFunction[],
  comparison: Comparison,
  side: "base" | "current",
  limit: number,
): void {
  lines.push(`### ${title} (${entries.length})`);
  const rows = entries
    .toSorted((left, right) => compareEntries(left.entry, right.entry))
    .map(
      ({ entry, reason }) =>
        `| ${functionName(entry)} | ${context(entry)} | ${location(entry, comparison.sources, side)} | ${entry.cognitive} | ${entry.cyclomatic} | ${escapeCell(reason)} |`,
    );
  table(
    lines,
    ["Function", "Area / language", "Source", "Cognitive", "Cyclomatic", "Context"],
    rows,
    limit,
  );
}

function changedFunctions(lines: string[], comparison: Comparison, limit: number): void {
  const { changes, sources } = comparison;
  const measured = changes.files.filter((file) => file.baseMeasured || file.currentMeasured);
  lines.push(
    "## Functions in changed files",
    "",
    `${changes.files.length} changed paths; ${measured.length} appear in either analyzer report. ${changes.matched.length} matched functions, ${changes.currentOnly.length} current-only and ${changes.baseOnly.length} base-only functions.`,
    "",
    "This includes unchanged functions in changed files. cccc supplies start lines, not body ranges; the report does not claim exact changed-body attribution.",
    "",
    "A pair is a function of the same kind and name under matched parents, declared on a line the diff leaves unchanged or, when both declarations sit in the same changed hunk, the only such function there on each side (never a method or constructor, whose class cccc omits). Ambiguous candidates remain separate; file moves are represented as additions and deletions. Missing counterparts are never scored as zero.",
    "",
    sources.currentRevision
      ? `Current source: commit \`${sources.currentRevision}\`. Base source: merge base \`${sources.baseRevision}\`.`
      : `Current source: working tree (uncommitted or untracked files); current locations are not linked to stale HEAD content. Base source: merge base \`${sources.baseRevision}\`.`,
    "",
  );
  if (measured.length === 0) lines.push("No changed paths appear in the analyzer reports.", "");
  matchedFunctions(lines, comparison, limit);
  const isAdded = (entry: UnmatchedFunction) =>
    ["added-file", "untracked-file"].includes(entry.reason);
  unmatchedFunctions(
    lines,
    "Functions in added or untracked files",
    changes.currentOnly.filter(isAdded),
    comparison,
    "current",
    limit,
  );
  unmatchedFunctions(
    lines,
    "Functions in deleted files",
    changes.baseOnly.filter((entry) => entry.reason === "deleted-file"),
    comparison,
    "base",
    limit,
  );
  unmatchedFunctions(
    lines,
    "Unmatched current functions",
    changes.currentOnly.filter((entry) => !isAdded(entry)),
    comparison,
    "current",
    limit,
  );
  unmatchedFunctions(
    lines,
    "Unmatched base functions",
    changes.baseOnly.filter((entry) => entry.reason !== "deleted-file"),
    comparison,
    "base",
    limit,
  );
  lines.push(
    "### Changed-file coverage",
    "",
    "A dash means the path was absent from that analyzer report; it does not prove why it was omitted. Zero means an analyzed file with no functions.",
  );
  table(
    lines,
    ["Path", "Git status", "Base functions", "Current functions"],
    changes.files.map(
      (file) =>
        `| ${escapeCell(file.path)} | ${file.status} | ${file.baseMeasured ? file.baseFunctions : "—"} | ${file.currentMeasured ? file.currentFunctions : "—"} |`,
    ),
    limit,
  );
}

function groupValue(
  current: string | number | undefined,
  base: string | number | undefined,
  comparing: boolean,
): string {
  if (!comparing) return String(current ?? "—");
  return `${base ?? "—"} → ${current ?? "—"}`;
}

function metricPair(
  group: BreakdownGroup | undefined,
  metric: "cognitive" | "cyclomatic",
): string | undefined {
  return group ? `${group[metric].max} / ${group[metric].p95}` : undefined;
}

function breakdownTable(
  lines: string[],
  title: string,
  current: BreakdownGroup[],
  base: BreakdownGroup[] | undefined,
  limit: number,
): void {
  const currentGroups = new Map(current.map((group) => [group.label, group]));
  const baseGroups = new Map(base?.map((group) => [group.label, group]));
  const labels = Array.from(new Set(current.concat(base ?? []).map((group) => group.label))).sort();
  lines.push(`### ${title}`);
  const rows = labels.map((label) => {
    const after = currentGroups.get(label);
    const before = baseGroups.get(label);
    const comparing = base !== undefined;
    return `| ${escapeCell(label)} | ${groupValue(after?.fileCount, before?.fileCount, comparing)} | ${groupValue(after?.functionCount, before?.functionCount, comparing)} | ${groupValue(metricPair(after, "cognitive"), metricPair(before, "cognitive"), comparing)} | ${groupValue(metricPair(after, "cyclomatic"), metricPair(before, "cyclomatic"), comparing)} |`;
  });
  table(
    lines,
    ["Group", "Files", "Functions", "Cognitive max / P95", "Cyclomatic max / P95"],
    rows,
    limit,
  );
}

function breakdowns(
  lines: string[],
  current: Report,
  base: Report | undefined,
  limit: number,
): void {
  const groups = summarizeBreakdowns(current);
  const previous = base ? summarizeBreakdowns(base) : undefined;
  lines.push(
    "## Area, language and module breakdowns",
    "",
    "Each function contributes once per dimension. Each group's maximum/P95 is calculated independently; language scores are not a universal maintainability scale. Area and module labels follow file-path conventions; embedded tests retain their file's area.",
    "",
  );
  if (base)
    lines.push(
      "Values read base → current. A dash means that group has no measured files on that side.",
      "",
    );
  breakdownTable(lines, "Owned area", groups.areas, previous?.areas, limit);
  breakdownTable(lines, "Language", groups.languages, previous?.languages, limit);
  breakdownTable(lines, "Module", groups.modules, previous?.modules, limit);
}

function summaryRow(label: string, current: number, base?: number): string {
  if (base === undefined) return `| ${label} | ${current} |`;
  return `| ${label} | ${base} | ${current} | ${signed(current - base)} |`;
}

function projectSummary(lines: string[], current: Report, base?: Report): void {
  const summary = current.summary;
  const previous = base?.summary;
  lines.push(
    "## Project summary (background)",
    "",
    base ? "| Metric | Base | Current | Change |" : "| Metric | Current |",
    base ? "| --- | ---: | ---: | ---: |" : "| --- | ---: |",
    summaryRow("Files", summary.file_count, previous?.file_count),
    summaryRow("Functions", summary.function_count, previous?.function_count),
    summaryRow("Maximum cognitive", summary.cognitive.max, previous?.cognitive.max),
    summaryRow("P95 cognitive", summary.cognitive.p95, previous?.cognitive.p95),
    summaryRow("Maximum cyclomatic", summary.cyclomatic.max, previous?.cyclomatic.max),
    summaryRow("P95 cyclomatic", summary.cyclomatic.p95, previous?.cyclomatic.p95),
    "",
    "Functions include nested functions, each scored independently. P95 uses the nearest rank. Changes in scope or function count affect the distribution; a lower aggregate score is not proof of improved design.",
    "",
  );
}

export function renderReport(current: Report, comparison?: Comparison, limit = Infinity): string {
  const lines = [
    "# Code quality",
    "",
    "Informational complexity metrics; no complexity threshold is enforced. Existing types, lint, structural checks, tests, duplication checks and applicable runtime budgets remain the quality foundation.",
    "",
  ];
  if (comparison) changedFunctions(lines, comparison, limit);
  else
    lines.push(
      "No baseline was supplied; this is the current project scorecard. Use `--base <git-ref>` to put functions in changed files first.",
      "",
    );
  breakdowns(lines, current, comparison?.base, limit);
  projectSummary(lines, current, comparison?.base);
  lines.push("## Highest cognitive complexity (current top 20; background)");
  const rows = flattenFunctions(current)
    .sort(compareEntries)
    .slice(0, 20)
    .map(
      (entry) =>
        `| ${escapeCell(entry.name)} | ${escapeCell(entry.kind)} | ${location(entry, comparison?.sources)} | ${entry.cognitive} | ${entry.cyclomatic} |`,
    );
  table(lines, ["Function", "Kind", "Location", "Cognitive", "Cyclomatic"], rows, limit);
  return lines.join("\n");
}

/** Keep CI previews bounded by UTF-8 bytes as well as row counts; full artifacts retain all rows. */
export function renderSummary(current: Report, comparison?: Comparison): string {
  for (const limit of [100, 20, 0]) {
    const markdown = renderReport(current, comparison, limit);
    if (Buffer.byteLength(markdown, "utf8") <= 900_000) return markdown;
  }
  throw new Error("Code quality summary exceeds the output budget");
}
