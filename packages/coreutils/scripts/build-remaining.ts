import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { buildChecksums, stageChecksumsInParallel } from "./build-checksums.ts";
import { packageRoot, releaseDirectory, workspaceRoot } from "./build-config.ts";
import { buildDate } from "./build-date.ts";
import {
  buildFamilyPrograms,
  stageFamilyPrograms,
  type ProgramBuildOptions,
} from "./build-family.ts";
import { buildWc } from "./build-wc.ts";
import { readStrippedChecksumProgram } from "./checksum-artifact.ts";
import { checksumNames, coreutilsNames, coreutilsPackageNames } from "./programs.ts";

/** Coreutils commands not built by echo, utilities, clear, or checksums leaf routes. */
export const remainingCoreutilsNames: readonly string[] = ["date", "cut", "tr", "wc"].concat(
  coreutilsPackageNames,
);

const remainingNameSet: ReadonlySet<string> = new Set(remainingCoreutilsNames);

export function isProgramPrepared(
  name: string,
  root = packageRoot,
  release = releaseDirectory,
): boolean {
  const rawPath = resolve(release, `${name}.wasm`);
  const stagedPath = resolve(root, "dist", `${name}.wasm`);
  const derivationPath = resolve(root, "dist", `${name}-program.json`);
  const required = [rawPath, stagedPath, `${stagedPath}.gz`, `${stagedPath}.br`, derivationPath];
  if (!required.every((path) => existsSync(path))) return false;
  if (!checksumNames.some((checksum) => checksum === name)) return true;
  try {
    readStrippedChecksumProgram({
      raw: readFileSync(rawPath),
      stagedPath,
      derivationBytes: readFileSync(derivationPath),
    });
    return true;
  } catch {
    return false;
  }
}

function signalChildGroup(child: ReturnType<typeof spawn>, signal: NodeJS.Signals): void {
  const pid = child.pid;
  if (!pid) return;
  try {
    if (process.platform !== "win32") process.kill(-pid, signal);
    else child.kill(signal);
  } catch {
    // Child already exited.
  }
}

async function stageOne(
  name: string,
  active: Set<ReturnType<typeof spawn>>,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  await new Promise<void>((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [import.meta.filename, "--stage-one", name], {
      cwd: workspaceRoot,
      env: process.env,
      stdio: "inherit",
      detached: process.platform !== "win32",
    });
    active.add(child);
    const cleanup = () => active.delete(child);
    child.once("error", (error) => {
      signalChildGroup(child, "SIGTERM");
      cleanup();
      rejectPromise(error);
    });
    child.once("exit", (code, exitSignal) => {
      const ok = code === 0 && !signal.aborted;
      if (!ok) signalChildGroup(child, "SIGTERM");
      cleanup();
      if (ok) resolvePromise();
      else rejectPromise(new Error(`Staging ${name} failed (${exitSignal ?? code})`));
    });
  });
}

async function stageRemainingInParallel(names: readonly string[]): Promise<void> {
  const limit = Math.max(1, Math.min(4, availableParallelism(), names.length));
  const active = new Set<ReturnType<typeof spawn>>();
  const controller = new AbortController();
  let nextIndex = 0;
  let failure: unknown;
  const terminate = (signal: NodeJS.Signals) => {
    if (!controller.signal.aborted) controller.abort(new Error(`Interrupted by ${signal}`));
    for (const child of active) signalChildGroup(child, signal);
  };
  const onSigint = () => terminate("SIGINT");
  const onSigterm = () => terminate("SIGTERM");
  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigterm);
  const runNext = async (name: string) => {
    try {
      await stageOne(name, active, controller.signal);
    } catch (error) {
      failure ??= error;
      if (!controller.signal.aborted) controller.abort(error);
      for (const child of active) signalChildGroup(child, "SIGTERM");
    }
  };
  const worker = async () => {
    while (failure === undefined && !controller.signal.aborted) {
      const name = names[nextIndex++];
      if (!name) return;
      await runNext(name);
    }
  };
  try {
    await Promise.all(Array.from({ length: limit }, () => worker()));
  } finally {
    process.removeListener("SIGINT", onSigint);
    process.removeListener("SIGTERM", onSigterm);
  }
  if (failure !== undefined) throw failure;
  controller.signal.throwIfAborted();
}

export interface BuildRemainingOptions extends ProgramBuildOptions {
  readonly isPrepared?: (name: string) => boolean;
  readonly buildChecksums?: () => void;
  readonly stageChecksums?: (names: readonly string[]) => Promise<void> | void;
  readonly buildDate?: (options?: ProgramBuildOptions) => void;
  readonly buildWc?: (options?: ProgramBuildOptions) => void;
  readonly buildFamily?: typeof buildFamilyPrograms;
  readonly stageRemaining?: (names: readonly string[]) => Promise<void> | void;
}

/**
 * Builds and stages the remaining coreutils guests without repeating echo,
 * utilities, clear, or already-staged checksum builds from earlier steps.
 */
export async function buildRemainingCoreutils(options: BuildRemainingOptions = {}): Promise<void> {
  const buildFamily = options.buildFamily ?? buildFamilyPrograms;
  (options.buildDate ?? buildDate)(options);
  buildFamily(["-p", "waffle-cut", "-p", "waffle-tr", "--bins"], ["cut", "tr"], options);
  (options.buildWc ?? buildWc)(options);
  buildFamily(["-p", "waffle-coreutils", "--bins"], coreutilsPackageNames, options);
  await (options.stageRemaining ?? stageRemainingInParallel)(remainingCoreutilsNames);

  const check = options.isPrepared ?? isProgramPrepared;
  const missingChecksums = checksumNames.filter((name) => !check(name));
  if (missingChecksums.length > 0) {
    (options.buildChecksums ?? buildChecksums)();
    await (options.stageChecksums ?? stageChecksumsInParallel)(checksumNames);
  }

  const missing = coreutilsNames.filter((name) => !check(name));
  assert.equal(
    missing.length,
    0,
    `Missing prepared coreutils programs before pack: ${missing.join(", ")}`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const stageFlag = process.argv.indexOf("--stage-one");
  if (stageFlag >= 0) {
    const name = process.argv[stageFlag + 1];
    if (!name || !remainingNameSet.has(name)) {
      throw new Error(`Unknown remaining coreutils program: ${name ?? ""}`);
    }
    stageFamilyPrograms([name]);
  } else {
    await buildRemainingCoreutils();
  }
}
