// Advisory Knip runner and configuration for production-only unused files, exports and types.
// Derives its entry points dynamically from package.json runtime exports and Worker/SharedWorker
// entries discovered through graph.ts, excluding tests, tooling and scripts.
// Runs Knip against a staged production-only workspace with a stripped manifest so Knip cannot
// independently pull in shadowed conditions, types-only targets, or excluded-directory exports.
// Discovery report only; never a blocking quality gate or sole authorization to delete code.
// Usage: bun tooling/owners/knip-production.ts [--manifest <package.json>] [knip-args...]
import type { KnipConfig } from "knip";
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { packageRoots, reachableGraph } from "./graph.ts";
import {
  isProduction,
  isProductionSourceOrDeclaration,
  packageFiles,
  packageRoot,
  productionGlobs,
} from "./map.ts";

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
  } satisfies KnipConfig;
}

function linkOrCopy(sourcePath: string, targetPath: string): void {
  mkdirSync(dirname(targetPath), { recursive: true });
  try {
    linkSync(sourcePath, targetPath);
  } catch {
    copyFileSync(sourcePath, targetPath);
  }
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

function stageProductionWorkspace(manifestPath: string, stagedRoot: string): string {
  const sourceRoot = dirname(manifestPath);
  writeStagedManifest(manifestPath, stagedRoot);
  writeStagedTsConfig(sourceRoot, stagedRoot);
  for (const relPath of packageFiles(sourceRoot)) {
    if (!isProductionSourceOrDeclaration(relPath)) continue;
    linkOrCopy(join(sourceRoot, relPath), join(stagedRoot, relPath));
  }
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
}

export function runProductionKnip(options: RunProductionKnipOptions = {}): string {
  const manifestPath = resolve(options.manifestPath ?? join(packageRoot, "package.json"));
  const stagedRoot = mkdtempSync(
    join(process.env.WAFFLE_SCRATCH_ROOT ?? tmpdir(), "waffle-knip-prod-"),
  );
  try {
    const configPath = stageProductionWorkspace(manifestPath, stagedRoot);
    const knipBin = join(packageRoot, "node_modules", ".bin", "knip");
    const args = [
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
    ].concat(options.extraArgs ?? []);
    return execFileSync(knipBin, args, { cwd: stagedRoot, encoding: "utf8" });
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
  const extraArgs: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg !== "--manifest") {
      extraArgs.push(arg);
      continue;
    }
    const next = argv[index + 1];
    if (!next || next.startsWith("--")) {
      throw new Error("knip-production: --manifest requires a path to package.json");
    }
    manifestPath = next;
    index += 1;
  }
  return { manifestPath, extraArgs };
}

function main(): void {
  const { manifestPath, extraArgs } = parseCliArgs(process.argv.slice(2));
  const output = runProductionKnip({ manifestPath, extraArgs });
  if (output.length > 0) process.stdout.write(output);
}

export default buildProductionKnipConfig();

if (import.meta.main) {
  main();
}
