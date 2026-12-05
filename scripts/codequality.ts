import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs, promisify } from "node:util";
import { summarizeBreakdowns } from "./codequality-breakdown.ts";
import { summarizeChanges } from "./codequality-changes.ts";
import { readGitComparison, readLineMaps } from "./codequality-git.ts";
import { renderReport, renderSummary, type Comparison } from "./codequality-render.ts";
import { parseReport, type Report } from "./codequality-report.ts";

const execute = promisify(execFile);
const version = "1.9.1";
const installHint = `Code quality requires cccc ${version} on PATH (or CCCC). Install with: cargo install cccc-cli --version ${version} --locked`;
const stopped = new AbortController();
const stop = () => stopped.abort();

async function command(binary: string, args: string[], cwd: string, signal = stopped.signal) {
  return execute(binary, args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: 60_000,
    signal,
  });
}

async function analyzer() {
  const selected = process.env.CCCC || "cccc";
  // Resolve once so the base scan, which runs in another directory, uses the verified binary.
  const found = /[/\\]/.test(selected) ? selected : Bun.which(selected);
  if (!found) {
    throw new Error(installHint);
  }
  const binary = resolve(found);
  try {
    const result = await command(binary, ["--version"], process.cwd());
    if (result.stdout.trim() !== `cccc ${version}`) {
      throw new Error(`Expected cccc ${version}; received ${result.stdout.trim()}`);
    }
  } catch (cause) {
    throw new Error(installHint, { cause });
  }
  return binary;
}

async function scan(binary: string, directory: string, config: string) {
  const { stdout, stderr } = await command(
    binary,
    ["--config", config, "--no-cache", "--jobs", "4", "."],
    directory,
  );
  // cccc can return success after skipping an unreadable file. Never publish that as a clean scan.
  if (stderr.trim()) throw new Error(`Incomplete code quality analysis:\n${stderr}`);
  return parseReport(stdout);
}

async function removeCheckout(root: string, checkout: string, temporary: string) {
  const signal = AbortSignal.timeout(30_000);
  const result = await command("git", ["worktree", "list", "--porcelain", "-z"], root, signal);
  if (result.stdout.split("\0").includes(`worktree ${checkout}`)) {
    await command("git", ["worktree", "remove", "--force", checkout], root, signal);
  }
  // If Git cannot remove its registration, retain the path for explicit recovery.
  await rm(temporary, { recursive: true, force: true });
}

/** Scan the base in a temporary checkout and read from it before the checkout is removed. */
async function compare<T>(
  binary: string,
  root: string,
  config: string,
  mergeBase: string,
  inspect: (report: Report, checkout: string) => Promise<T>,
) {
  const temporary = await realpath(await mkdtemp(join(tmpdir(), "codequality-")));
  const checkout = join(temporary, "base");
  let result: { report: Report; inspected: T } | undefined;
  const errors: unknown[] = [];
  try {
    await command(
      "git",
      ["-c", "core.hooksPath=/dev/null", "worktree", "add", "--detach", checkout, mergeBase],
      root,
    );
    // Only analyze the base's source. Run the current binary and configuration on both revisions.
    const report = await scan(binary, checkout, config);
    result = { report, inspected: await inspect(report, checkout) };
  } catch (error) {
    errors.push(error);
  }
  try {
    await removeCheckout(root, checkout, temporary);
  } catch (error) {
    errors.push(
      new Error(`Could not clean up code quality checkout ${checkout}`, { cause: error }),
    );
  }
  if (errors.length) {
    const messages = errors.map((error) =>
      error instanceof Error ? error.message : String(error),
    );
    throw new AggregateError(errors, messages.join("\n"));
  }
  if (!result) throw new Error("Base analysis did not produce a report");
  return result;
}

/** The base checkout always covers the whole repository, so the current scan must too. */
async function requireWorktreeRoot(git: (args: string[]) => Promise<string>, root: string) {
  const top = (await git(["rev-parse", "--show-toplevel"])).replace(/\n$/, "");
  if ((await realpath(top)) === (await realpath(root))) return;
  throw new Error(`--base requires --root to be the repository root (${top})`);
}

async function saveReports(directory: string, json: string, markdown: string): Promise<void> {
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "codequality.json"), json + "\n");
  await writeFile(join(directory, "codequality.md"), markdown);
}

async function main() {
  const { values } = parseArgs({
    options: {
      base: { type: "string" },
      root: { type: "string" },
      json: { type: "boolean", default: false },
      "report-dir": { type: "string" },
      help: { type: "boolean", short: "h" },
    },
    strict: true,
  });
  if (values.help) {
    console.log(
      "Usage: bun run codequality [--base <git-ref>] [--json] [--report-dir <directory>] [--root <repository>]",
    );
    console.log(
      `Measures source with cccc ${version}; scores are advisory, reported read/parse errors fail.`,
    );
    return;
  }
  const root = resolve(values.root || join(import.meta.dirname, ".."));
  const config = join(root, "cccc.toml");
  const binary = await analyzer();
  const git = async (args: string[]) =>
    (await command("git", ["--no-pager"].concat(args), root)).stdout;
  if (values.base === "") throw new Error("--base requires a Git revision");
  if (values.base) await requireWorktreeRoot(git, root);
  const metadata = values.base ? await readGitComparison(git, values.base) : undefined;
  const current = await scan(binary, root, config);
  let comparison: Comparison | undefined;
  if (metadata) {
    const readCurrent = (path: string) => readFile(join(root, path), "utf8");
    const { report: base, inspected: files } = await compare(
      binary,
      root,
      config,
      metadata.mergeBase,
      (report, checkout) => {
        const readBase = (path: string) => readFile(join(checkout, path), "utf8");
        return readLineMaps(git, readBase, readCurrent, metadata, current, report);
      },
    );
    comparison = {
      base,
      changes: summarizeChanges(base, current, files),
      sources: metadata.sources,
    };
  }
  const report = comparison
    ? {
        current,
        ...comparison,
        mergeBase: metadata?.mergeBase,
        breakdowns: {
          current: summarizeBreakdowns(current),
          base: summarizeBreakdowns(comparison.base),
        },
      }
    : current;
  const json = JSON.stringify(report);
  if (values["report-dir"]) {
    await saveReports(resolve(values["report-dir"]), json, renderReport(current, comparison));
  }
  console.log(values.json ? json : renderSummary(current, comparison));
}

process.once("SIGINT", stop);
process.once("SIGTERM", stop);
try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  process.removeListener("SIGINT", stop);
  process.removeListener("SIGTERM", stop);
}
