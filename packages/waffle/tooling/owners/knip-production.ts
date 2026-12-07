// Advisory Knip runner and configuration for production-only unused files, exports and types.
// Derives its entry points dynamically from package.json runtime exports and Worker/SharedWorker
// entries discovered through graph.ts, excluding tests, tooling and scripts.
// Runs Knip against a staged copy of production files with a stripped manifest so Knip cannot
// independently pull in shadowed conditions, types-only targets, or excluded-directory exports,
// and never shares inodes with repository source files.
// Discovery report only; never a blocking quality gate or sole authorization to delete code.
// Usage: bun tooling/owners/knip-production.ts [--manifest <package.json>] [read-only knip-args...]
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { startOwned } from "../../scripts/owned-command.ts";
import { packageRoots, reachableGraph } from "./graph.ts";
import {
  isProduction,
  isProductionSourceOrDeclaration,
  packageFiles,
  packageRoot,
  productionGlobs,
} from "./map.ts";

const allowedBooleanFlags = new Set([
  "--no-progress",
  "-n",
  "--no-exit-code",
  "--no-config-hints",
  "--no-tag-hints",
  "--debug",
  "-d",
  "--trace",
  "--duration",
  "-u",
  "--performance",
  "--help",
  "-h",
]);

const allowedValueFlags = new Set([
  "--reporter",
  "--reporter-options",
  "--max-issues",
  "--max-show-issues",
  "--include",
  "--exclude",
  "--tags",
  "--trace-file",
  "--trace-export",
]);

const allowedReporters = new Set([
  "symbols",
  "compact",
  "codeowners",
  "cycles",
  "disclosure",
  "codeclimate",
  "json",
  "markdown",
  "sarif",
  "github-actions",
]);

const stageYieldBatch = 64;

interface ProductionKnipConfig {
  readonly includeEntryExports: boolean;
  readonly bun: boolean;
  readonly typescript: boolean;
  readonly vite: boolean;
  readonly playwright: boolean;
  readonly vitest: boolean;
  readonly "github-actions": boolean;
  readonly ignore: readonly string[];
  readonly tags: readonly string[];
  readonly entry: readonly string[];
  readonly project: readonly string[];
}

function resolveKnipEntrypoint(): string {
  const repoRequire = createRequire(join(packageRoot, "..", "..", "package.json"));
  const standardsPkg = repoRequire.resolve("@shaulavo/standards/package.json");
  const standardsRequire = createRequire(standardsPkg);
  const knipPkgPath = standardsRequire.resolve("knip/package.json");
  const knipPkg = JSON.parse(readFileSync(knipPkgPath, "utf8")) as {
    readonly bin?: string | Readonly<Record<string, string>>;
  };
  const binRel = typeof knipPkg.bin === "string" ? knipPkg.bin : knipPkg.bin?.knip;
  if (!binRel)
    throw new Error("knip-production: could not resolve knip binary from @shaulavo/standards");
  return resolve(dirname(knipPkgPath), binRel);
}

export function buildProductionKnipConfig(manifestPath = join(packageRoot, "package.json")) {
  const root = dirname(manifestPath);
  const exportRoots = packageRoots(manifestPath).filter(isProduction);
  const { workers } = reachableGraph(exportRoots, root);
  const entries = Array.from(new Set(exportRoots.concat(workers)))
    .sort()
    .map((path) => `${path}!`);
  const project = productionGlobs.map((glob) => `${glob}!`).concat(["!**/*.test.ts!"]);
  return {
    includeEntryExports: false,
    bun: false,
    typescript: false,
    vite: false,
    playwright: false,
    vitest: false,
    "github-actions": false,
    ignore: ["tests/**", "tooling/**", "scripts/**", "**/*.test.ts"],
    tags: ["-@browserEntry", "-@compileFixture", "-@public"],
    entry: entries,
    project,
  } satisfies ProductionKnipConfig;
}

function validateFlagValue(flag: string, value: string): void {
  if (flag === "--reporter" && !allowedReporters.has(value)) {
    throw new Error(
      `knip-production: disallowed reporter "${value}"; only built-in reporters are allowed`,
    );
  }
}

function readOptionValue(argv: readonly string[], index: number, flag: string): string {
  const next = argv[index + 1];
  if (!next || next.startsWith("-")) {
    throw new Error(`knip-production: ${flag} requires a value`);
  }
  validateFlagValue(flag, next);
  return next;
}

function validateInlineValueFlag(arg: string, flag: string, equals: number): string {
  const value = arg.slice(equals + 1);
  if (value.length === 0) {
    throw new Error(`knip-production: ${flag} requires a value`);
  }
  validateFlagValue(flag, value);
  return arg;
}

function validateForwardedArgs(args: readonly string[]): string[] {
  const validated: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    const equals = arg.indexOf("=");
    const flag = equals >= 0 ? arg.slice(0, equals) : arg;
    if (equals < 0 && allowedBooleanFlags.has(flag)) {
      validated.push(arg);
      continue;
    }
    if (!allowedValueFlags.has(flag)) {
      throw new Error(
        `knip-production: disallowed or mutating option "${arg}"; only read-only reporting options are allowed`,
      );
    }
    if (equals >= 0) {
      validated.push(validateInlineValueFlag(arg, flag, equals));
      continue;
    }
    validated.push(arg, readOptionValue(args, index, flag));
    index += 1;
  }
  return validated;
}

function copyIsolated(sourcePath: string, targetPath: string): void {
  mkdirSync(dirname(targetPath), { recursive: true });
  copyFileSync(sourcePath, targetPath);
}

function writeStagedManifest(manifestPath: string, stagedRoot: string): void {
  const raw = JSON.parse(readFileSync(manifestPath, "utf8")) as {
    readonly name?: string;
    readonly type?: string;
  };
  const stripped = {
    name: raw.name ?? "waffle-production-knip",
    type: raw.type ?? "module",
  };
  writeFileSync(join(stagedRoot, "package.json"), JSON.stringify(stripped, null, 2), "utf8");
}

function writeStagedTsConfig(sourceRoot: string, stagedRoot: string): void {
  const sourceTsConfig = join(sourceRoot, "tsconfig.json");
  let compilerOptions: Record<string, unknown> = {
    target: "ES2023",
    module: "ESNext",
    moduleResolution: "bundler",
    allowImportingTsExtensions: true,
    noEmit: true,
    skipLibCheck: true,
    strict: true,
    types: [],
  };
  if (existsSync(sourceTsConfig)) {
    const parsed = JSON.parse(readFileSync(sourceTsConfig, "utf8")) as {
      readonly compilerOptions?: Record<string, unknown>;
    };
    if (parsed.compilerOptions) compilerOptions = parsed.compilerOptions;
  }
  const stagedConfig = { compilerOptions, include: productionGlobs };
  writeFileSync(join(stagedRoot, "tsconfig.json"), JSON.stringify(stagedConfig, null, 2), "utf8");
}

async function stageProductionWorkspace(
  manifestPath: string,
  stagedRoot: string,
  signal?: AbortSignal,
): Promise<string> {
  signal?.throwIfAborted();
  const sourceRoot = dirname(manifestPath);
  writeStagedManifest(manifestPath, stagedRoot);
  writeStagedTsConfig(sourceRoot, stagedRoot);
  const files = packageFiles(sourceRoot).filter(isProductionSourceOrDeclaration);
  for (let index = 0; index < files.length; index += 1) {
    if (index % stageYieldBatch === 0) {
      await Bun.sleep(0);
      signal?.throwIfAborted();
    }
    const relPath = files[index]!;
    copyIsolated(join(sourceRoot, relPath), join(stagedRoot, relPath));
  }
  signal?.throwIfAborted();
  const sourceNodeModules = join(sourceRoot, "node_modules");
  if (existsSync(sourceNodeModules)) {
    symlinkSync(sourceNodeModules, join(stagedRoot, "node_modules"), "dir");
  }
  const configPath = join(stagedRoot, "knip.production.json");
  const config = buildProductionKnipConfig(manifestPath);
  writeFileSync(configPath, JSON.stringify(config, null, 2), "utf8");
  return configPath;
}

interface RunProductionKnipOptions {
  readonly manifestPath?: string;
  readonly extraArgs?: readonly string[];
  readonly signal?: AbortSignal;
}

export async function runProductionKnip(options: RunProductionKnipOptions = {}): Promise<string> {
  const forwarded = validateForwardedArgs(options.extraArgs ?? []);
  const manifestPath = resolve(options.manifestPath ?? join(packageRoot, "package.json"));
  options.signal?.throwIfAborted();
  const stagedRoot = mkdtempSync(
    join(process.env.WAFFLE_SCRATCH_ROOT ?? tmpdir(), "waffle-knip-prod-"),
  );
  try {
    const configPath = await stageProductionWorkspace(manifestPath, stagedRoot, options.signal);
    const knipEntry = resolveKnipEntrypoint();
    const command = [
      process.execPath,
      knipEntry,
      "--directory",
      stagedRoot,
      "--config",
      configPath,
      "--production",
      "--include",
      "files,exports,types",
      "--no-gitignore",
      "--no-progress",
      "--no-exit-code",
    ].concat(forwarded);
    const result = await startOwned(command, {
      cwd: stagedRoot,
      output: "pipe",
      signal: options.signal,
      timeoutMs: 300_000,
    }).result;
    if (result.stopped) {
      throw new Error(`knip-production: knip ${result.timedOut ? "timed out" : "was interrupted"}`);
    }
    if (result.exitCode !== 0) {
      const detail = result.stderr.trim() || result.stdout.trim();
      throw new Error(
        `knip-production: knip failed (${result.exitCode})${detail ? `: ${detail}` : ""}`,
      );
    }
    return result.stdout;
  } finally {
    rmSync(stagedRoot, { recursive: true, force: true });
  }
}

interface ParsedCli {
  readonly manifestPath?: string;
  readonly extraArgs: string[];
}

function parseCliArgs(argv: readonly string[]): ParsedCli {
  let manifestPath: string | undefined;
  const rawExtra: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg !== "--manifest") {
      rawExtra.push(arg);
      continue;
    }
    manifestPath = readOptionValue(argv, index, "--manifest");
    index += 1;
  }
  return { manifestPath, extraArgs: validateForwardedArgs(rawExtra) };
}

async function main(): Promise<void> {
  const { manifestPath, extraArgs } = parseCliArgs(process.argv.slice(2));
  const controller = new AbortController();
  let interrupted: NodeJS.Signals | undefined;
  const onSignal = (signal: NodeJS.Signals) => {
    interrupted = signal;
    controller.abort(signal);
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  try {
    const output = await runProductionKnip({ manifestPath, extraArgs, signal: controller.signal });
    if (output.length > 0) process.stdout.write(output);
  } catch (error) {
    if (!interrupted) throw error;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
  if (interrupted) process.kill(process.pid, interrupted);
}

export default buildProductionKnipConfig();

if (import.meta.main) {
  await main();
}
