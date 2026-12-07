import { mkdirSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";

const defaultPackageRoot = join(import.meta.dir, "..");
const MIN_DEFAULT_PARALLEL = 2;
const MAX_DEFAULT_PARALLEL = 12;

const VALUE_FLAGS = new Set([
  "-c",
  "--config",
  "--coverage-dir",
  "--coverage-reporter",
  "--cwd",
  "--env-file",
  "--max-concurrency",
  "-p",
  "--parallel-delay",
  "--path-ignore-patterns",
  "--preload",
  "--reporter",
  "--reporter-outfile",
  "--rerun-each",
  "--retry",
  "--seed",
  "--shard",
  "-t",
  "--test-name-pattern",
  "--timeout",
  "--timings",
]);

const SIGNAL_EXIT: Readonly<Record<string, number>> = {
  SIGHUP: 129,
  SIGINT: 130,
  SIGTERM: 143,
};

export interface UnitTestOptions {
  readonly packageRoot?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly cores?: number;
}

export interface UnitTestCommand {
  readonly bunArgs: readonly string[];
  readonly timingsDir?: string;
}

/** Resolves default full-suite worker count from `WAFFLE_TEST_PARALLEL` or host CPU count. */
export function defaultUnitParallelism(
  cores = availableParallelism(),
  env: NodeJS.ProcessEnv = process.env,
): number {
  const override = env.WAFFLE_TEST_PARALLEL?.trim();
  if (override !== undefined && override.length > 0) {
    if (!/^[1-9]\d*$/.test(override)) {
      throw new Error(`Invalid WAFFLE_TEST_PARALLEL: ${JSON.stringify(override)}`);
    }
    return Number(override);
  }
  return Math.min(MAX_DEFAULT_PARALLEL, Math.max(MIN_DEFAULT_PARALLEL, Math.floor(cores / 2)));
}

/** Whether `args` includes any positional test path or pattern outside option values. */
export function hasPositionalArg(args: readonly string[]): boolean {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--") return index + 1 < args.length;
    if (!arg.startsWith("-") || arg === "-") return true;
    if (!arg.includes("=") && VALUE_FLAGS.has(arg)) index += 1;
  }
  return false;
}

/**
 * Builds the `bun test` invocation for `bun run test`.
 * - Zero arguments: full `./tests` suite with host-aware `--parallel` and `.build/unit-test-timings.json`.
 * - Options-only arguments: scoped to `./tests` without injecting `--parallel` or `--timings`.
 * - Positional arguments: forwarded verbatim so focused runs stay untouched.
 */
export function buildUnitTestArgs(
  args: readonly string[],
  options: UnitTestOptions = {},
): UnitTestCommand {
  const root = options.packageRoot ?? defaultPackageRoot;
  if (args.length === 0) {
    const parallel = defaultUnitParallelism(options.cores, options.env);
    const timingsDir = join(root, ".build");
    const timingsFile = join(timingsDir, "unit-test-timings.json");
    return {
      bunArgs: [
        "test",
        "./tests",
        `--parallel=${parallel}`,
        `--timings=${timingsFile}`,
        "--update-timings",
      ],
      timingsDir,
    };
  }
  if (!hasPositionalArg(args)) {
    return { bunArgs: ["test", "./tests"].concat(args) };
  }
  return { bunArgs: ["test"].concat(args) };
}

/** Runs `bun test` as a transparent child in the caller's process group, forwarding signals. */
export async function runUnitTests(
  args: readonly string[],
  options: UnitTestOptions = {},
): Promise<number> {
  const root = options.packageRoot ?? defaultPackageRoot;
  const env = options.env ?? process.env;
  const { bunArgs, timingsDir } = buildUnitTestArgs(args, { ...options, packageRoot: root, env });
  if (timingsDir !== undefined) mkdirSync(timingsDir, { recursive: true });
  const child = Bun.spawn([process.execPath].concat(bunArgs), {
    cwd: root,
    env,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  const forward = (signal: NodeJS.Signals): void => {
    if (child.exitCode === null && child.signalCode === null) child.kill(signal);
  };
  const onInt = (): void => forward("SIGINT");
  const onTerm = (): void => forward("SIGTERM");
  process.on("SIGINT", onInt);
  process.on("SIGTERM", onTerm);
  try {
    const exitCode = await child.exited;
    if (child.signalCode !== null) return SIGNAL_EXIT[child.signalCode] ?? 1;
    return exitCode;
  } finally {
    process.removeListener("SIGINT", onInt);
    process.removeListener("SIGTERM", onTerm);
  }
}

if (import.meta.main) {
  process.exitCode = await runUnitTests(process.argv.slice(2));
}
