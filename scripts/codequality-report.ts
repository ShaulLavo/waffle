export interface FunctionReport {
  name: string;
  kind: string;
  line: number;
  cognitive: number;
  cyclomatic: number;
  children?: FunctionReport[];
}

export interface FileReport {
  path: string;
  cognitive: number;
  cyclomatic: number;
  functions: FunctionReport[];
  parse_errors?: string[];
}

export interface MetricSummary {
  sum: number;
  max: number;
  median: number;
  p90: number;
  p95: number;
}

export interface Summary {
  file_count: number;
  function_count: number;
  parse_error_count: number;
  parse_error_file_count: number;
  parse_error_files?: string[];
  cognitive: MetricSummary;
  cyclomatic: MetricSummary;
}

export interface Report {
  files: FileReport[];
  summary: Summary;
}

export interface FunctionEntry {
  path: string;
  name: string;
  kind: string;
  line: number;
  cognitive: number;
  cyclomatic: number;
  ancestors: Array<{ name: string; kind: string; line: number }>;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (!isObject(value)) throw new Error(`Invalid cccc report: ${label} must be an object`);
  return value;
}

function isArray(value: unknown): value is unknown[] {
  return Array.isArray(value);
}

function array(value: unknown, label: string): unknown[] {
  if (!isArray(value)) throw new Error(`Invalid cccc report: ${label} must be an array`);
  return value;
}

function integer(value: unknown, label: string, minimum = 0): void {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum) {
    throw new Error(`Invalid cccc report: ${label} must be an integer >= ${minimum}`);
  }
}

function string(value: unknown, label: string): void {
  if (typeof value !== "string") {
    throw new Error(`Invalid cccc report: ${label} must be a string`);
  }
}

function optionalStrings(value: unknown, label: string): void {
  if (value === undefined) return;
  array(value, label).forEach((entry, index) => string(entry, `${label}[${index}]`));
}

function validateFunction(value: unknown, label: string): void {
  const entry = object(value, label);
  string(entry.name, `${label}.name`);
  string(entry.kind, `${label}.kind`);
  integer(entry.line, `${label}.line`, 1);
  integer(entry.cognitive, `${label}.cognitive`);
  integer(entry.cyclomatic, `${label}.cyclomatic`);
  if (entry.children !== undefined) {
    array(entry.children, `${label}.children`).forEach((child, index) =>
      validateFunction(child, `${label}.children[${index}]`),
    );
  }
}

function validateFile(value: unknown, label: string): void {
  const file = object(value, label);
  string(file.path, `${label}.path`);
  integer(file.cognitive, `${label}.cognitive`);
  integer(file.cyclomatic, `${label}.cyclomatic`);
  array(file.functions, `${label}.functions`).forEach((entry, index) =>
    validateFunction(entry, `${label}.functions[${index}]`),
  );
  optionalStrings(file.parse_errors, `${label}.parse_errors`);
}

function validateMetric(value: unknown, label: string): void {
  const metric = object(value, label);
  for (const key of ["sum", "max", "median", "p90", "p95"]) {
    integer(metric[key], `${label}.${key}`);
  }
}

function assertReport(value: unknown): asserts value is Report {
  const report = object(value, "report");
  array(report.files, "files").forEach((file, index) => validateFile(file, `files[${index}]`));
  const summary = object(report.summary, "summary");
  for (const key of [
    "file_count",
    "function_count",
    "parse_error_count",
    "parse_error_file_count",
  ]) {
    integer(summary[key], `summary.${key}`);
  }
  optionalStrings(summary.parse_error_files, "summary.parse_error_files");
  validateMetric(summary.cognitive, "summary.cognitive");
  validateMetric(summary.cyclomatic, "summary.cyclomatic");
}

function addFunctions(
  entries: FunctionEntry[],
  path: string,
  functions: FunctionReport[],
  ancestors: FunctionEntry["ancestors"],
): void {
  for (const entry of functions) {
    entries.push({
      path,
      name: entry.name,
      kind: entry.kind,
      line: entry.line,
      cognitive: entry.cognitive,
      cyclomatic: entry.cyclomatic,
      ancestors,
    });
    addFunctions(
      entries,
      path,
      entry.children ?? [],
      ancestors.concat({ name: entry.name, kind: entry.kind, line: entry.line }),
    );
  }
}

export function flattenFunctions(report: Report): FunctionEntry[] {
  const entries: FunctionEntry[] = [];
  for (const file of report.files) {
    addFunctions(entries, file.path.replace(/^(?:\.\/)+/, ""), file.functions, []);
  }
  return entries;
}

function verifyMetric(metric: MetricSummary, values: number[], label: string): void {
  const sorted = values.toSorted((left, right) => left - right);
  const percentile = (percent: number) => sorted[Math.ceil((percent / 100) * sorted.length) - 1];
  const expected: MetricSummary = {
    sum: sorted.reduce((total, value) => total + value, 0),
    max: sorted[sorted.length - 1] ?? 0,
    median: percentile(50) ?? 0,
    p90: percentile(90) ?? 0,
    p95: percentile(95) ?? 0,
  };
  for (const key of ["sum", "max", "median", "p90", "p95"] as const) {
    if (metric[key] !== expected[key]) {
      throw new Error(`Incomplete cccc report: summary.${label}.${key} does not match functions`);
    }
  }
}

function verifyComplete(report: Report): void {
  const summary = report.summary;
  if (summary.parse_error_count > 0 || summary.parse_error_file_count > 0) {
    throw new Error("Incomplete cccc report: analyzer reported parse errors");
  }
  const errorFiles = report.files.filter((file) => (file.parse_errors?.length ?? 0) > 0);
  if (errorFiles.length > 0 || (summary.parse_error_files?.length ?? 0) > 0) {
    throw new Error("Incomplete cccc report: files contain parse errors");
  }
  const functions = flattenFunctions(report);
  if (report.files.length === 0 || functions.length === 0) {
    throw new Error("Empty cccc report: expected at least one file and one function");
  }
  if (summary.file_count !== report.files.length || summary.function_count !== functions.length) {
    throw new Error(
      "Incomplete cccc report: summary counts do not match files and nested functions",
    );
  }
  verifyMetric(
    summary.cognitive,
    functions.map((entry) => entry.cognitive),
    "cognitive",
  );
  verifyMetric(
    summary.cyclomatic,
    functions.map((entry) => entry.cyclomatic),
    "cyclomatic",
  );
}

export function parseReport(text: string): Report {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new Error("Invalid cccc JSON", { cause: error });
  }
  assertReport(value);
  verifyComplete(value);
  return value;
}
