import { execFile } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs, promisify } from "node:util";
import { parseReport, renderReport, type Report } from "./codequality-report.ts";

const execute = promisify(execFile);
const version = "1.9.1";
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
  const binary = /[/\\]/.test(selected) ? resolve(selected) : selected;
  try {
    const result = await command(binary, ["--version"], process.cwd());
    if (result.stdout.trim() !== `cccc ${version}`) {
      throw new Error(`Expected cccc ${version}; received ${result.stdout.trim()}`);
    }
  } catch (cause) {
    throw new Error(
      `Code quality requires cccc ${version} on PATH (or CCCC). Install with: cargo install cccc-cli --version ${version} --locked`,
      { cause },
    );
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
  const result = await command("git", ["worktree", "list", "--porcelain"], root, signal);
  if (result.stdout.split("\n").includes(`worktree ${checkout}`)) {
    await command("git", ["worktree", "remove", "--force", checkout], root, signal);
  }
  // If Git cannot remove its registration, retain the path for explicit recovery.
  await rm(temporary, { recursive: true, force: true });
}

async function compare(binary: string, root: string, config: string, ref: string) {
  const revision = await command(
    "git",
    ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`],
    root,
  );
  const merge = await command("git", ["merge-base", "HEAD", revision.stdout.trim()], root);
  const mergeBase = merge.stdout.trim();
  const temporary = await realpath(await mkdtemp(join(tmpdir(), "codequality-")));
  const checkout = join(temporary, "base");
  let report: Report | undefined;
  const errors: unknown[] = [];
  try {
    await command(
      "git",
      ["-c", "core.hooksPath=/dev/null", "worktree", "add", "--detach", checkout, mergeBase],
      root,
    );
    // Only analyze the base's source. Run the current binary and configuration on both revisions.
    report = await scan(binary, checkout, config);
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
  if (!report) throw new Error("Base analysis did not produce a report");
  return { mergeBase, report };
}

async function main() {
  const { values } = parseArgs({
    options: {
      base: { type: "string" },
      root: { type: "string" },
      json: { type: "boolean", default: false },
      help: { type: "boolean", short: "h" },
    },
    strict: true,
  });
  if (values.help) {
    console.log("Usage: bun run codequality [--base <git-ref>] [--json] [--root <repository>]");
    console.log(
      `Measures source with cccc ${version}; scores are advisory, reported read/parse errors fail.`,
    );
    return;
  }
  const root = resolve(values.root || join(import.meta.dirname, ".."));
  const config = join(root, "cccc.toml");
  const binary = await analyzer();
  const current = await scan(binary, root, config);
  const base = values.base ? await compare(binary, root, config, values.base) : undefined;
  if (values.json) {
    const report = base ? { current, base: base.report, mergeBase: base.mergeBase } : current;
    console.log(JSON.stringify(report));
    return;
  }
  console.log(renderReport(current, base?.report));
  if (base)
    console.log(
      `\nCompared with merge base \`${base.mergeBase}\` using cccc ${version} and the current configuration.`,
    );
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
