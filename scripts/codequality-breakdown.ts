import type { FunctionReport, Report } from "./codequality-report.ts";

export type SourceArea = "production" | "tests" | "tooling";
export type SourceLanguage = "TypeScript" | "JavaScript" | "Rust" | "Go" | "Other";

export interface PathClassification {
  area: SourceArea;
  language: SourceLanguage;
  module: string;
}

export interface BreakdownGroup {
  label: string;
  fileCount: number;
  functionCount: number;
  cognitive: { max: number; p95: number };
  cyclomatic: { max: number; p95: number };
}

export interface Breakdowns {
  areas: BreakdownGroup[];
  languages: BreakdownGroup[];
  modules: BreakdownGroup[];
}

const testDirectories = new Set(["test", "tests", "__tests__", "fixtures", "conformance"]);

function sourceArea(path: string, parts: string[]): SourceArea {
  const filename = parts.at(-1) ?? "";
  const directories = parts.slice(0, -1);
  if (
    directories.some((part) => testDirectories.has(part)) ||
    /(?:^|[._-])(?:tests?|spec)(?:[._-]|$)/.test(filename)
  ) {
    return "tests";
  }
  // Site src/scripts contains application code; only root/package/site scripts are tools.
  if (
    directories.includes("tooling") ||
    /^(?:scripts|tools)\//.test(path) ||
    /^(?:packages\/[^/]+|site)\/(?:scripts|tools)\//.test(path) ||
    /^(?:build|prepare)\.(?:[cm]?[jt]sx?|rs)$/.test(filename) ||
    /\.config\.[cm]?[jt]sx?$/.test(filename)
  ) {
    return "tooling";
  }
  return "production";
}

function sourceLanguage(path: string): SourceLanguage {
  if (/\.(?:ts|tsx|mts|cts)$/i.test(path)) return "TypeScript";
  if (/\.(?:js|jsx|mjs|cjs)$/i.test(path)) return "JavaScript";
  if (/\.rs$/i.test(path)) return "Rust";
  if (/\.go$/i.test(path)) return "Go";
  return "Other";
}

function sourceModule(parts: string[]): string {
  if (parts[0] === "packages" && parts.length >= 3) {
    const depth = parts[1] === "waffle" && parts.length > 3 ? 3 : 2;
    return parts.slice(0, depth).join("/");
  }
  return parts.length > 1 ? (parts[0] ?? "(root)") : "(root)";
}

/** File-path conventions only: embedded Rust test modules stay with their source file. */
export function classifyPath(path: string): PathClassification {
  const normalized = path.replaceAll("\\", "/").replace(/^(?:\.\/)+/, "");
  const parts = normalized.split("/");
  return {
    area: sourceArea(normalized, parts),
    language: sourceLanguage(normalized),
    module: sourceModule(parts),
  };
}

interface GroupSamples {
  label: string;
  fileCount: number;
  cognitive: number[];
  cyclomatic: number[];
}

function groupFor(groups: Map<string, GroupSamples>, label: string): GroupSamples {
  let group = groups.get(label);
  if (!group) {
    group = { label, fileCount: 0, cognitive: [], cyclomatic: [] };
    groups.set(label, group);
  }
  return group;
}

function addFunctions(groups: GroupSamples[], functions: FunctionReport[]): void {
  for (const entry of functions) {
    for (const group of groups) {
      group.cognitive.push(entry.cognitive);
      group.cyclomatic.push(entry.cyclomatic);
    }
    addFunctions(groups, entry.children ?? []);
  }
}

function distribution(values: number[]): { max: number; p95: number } {
  values.sort((left, right) => left - right);
  return {
    max: values.at(-1) ?? 0,
    p95: values[Math.ceil(0.95 * values.length) - 1] ?? 0,
  };
}

function summarizeGroups(groups: Map<string, GroupSamples>): BreakdownGroup[] {
  return Array.from(groups.values())
    .sort((left, right) => (left.label < right.label ? -1 : Number(left.label > right.label)))
    .map((group) => ({
      label: group.label,
      fileCount: group.fileCount,
      functionCount: group.cognitive.length,
      cognitive: distribution(group.cognitive),
      cyclomatic: distribution(group.cyclomatic),
    }));
}

/** Each input file and nested function contributes once to every breakdown dimension. */
export function summarizeBreakdowns(report: Pick<Report, "files">): Breakdowns {
  const areas = new Map<string, GroupSamples>();
  const languages = new Map<string, GroupSamples>();
  const modules = new Map<string, GroupSamples>();
  for (const file of report.files) {
    const classification = classifyPath(file.path);
    const groups = [
      groupFor(areas, classification.area),
      groupFor(languages, classification.language),
      groupFor(modules, classification.module),
    ];
    for (const group of groups) group.fileCount++;
    addFunctions(groups, file.functions);
  }
  return {
    areas: summarizeGroups(areas),
    languages: summarizeGroups(languages),
    modules: summarizeGroups(modules),
  };
}
