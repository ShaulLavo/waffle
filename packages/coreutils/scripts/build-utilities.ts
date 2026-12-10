import { execFileSync, spawn } from "node:child_process";
import { availableParallelism } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { verifyWasiGuest, wasiBuildEnvironment } from "../../../tools/program-build-tools.ts";
import { programReleaseEnvironment } from "../../../tools/program-optimize.ts";
import {
  prepareProgramLocales,
  programLocaleCargoCommand,
} from "../../../tools/program-locales/prepare.ts";
import {
  familyRecipe,
  packageRoot,
  programReleaseDirectory,
  targetDirectory,
  workspaceRoot,
} from "./build-config.ts";
import { stageFamilyPrograms } from "./build-family.ts";
import { prepareUtilitiesSource } from "./prepare-utilities-source.ts";
import { programTarget, utilityNames, verificationOptions } from "./programs.ts";

const manifest = resolve(packageRoot, "crates/utilities/Cargo.toml");
const cargoTarget = ".build/coreutils-utilities";

function cargoJobs(): string {
  return String(Math.max(1, Math.min(4, availableParallelism())));
}

/** Builds each upstream utility guest with only its English catalogs into the family release directory. */
export function buildUtilities() {
  const ownedSource = prepareUtilitiesSource();
  const jobs = `-j${cargoJobs()}`;
  for (const name of utilityNames) {
    const target = programTarget(name);
    const env = {
      ...wasiBuildEnvironment({ ...familyRecipe, target }, cargoTarget, { commandCwd: true }),
      ...programReleaseEnvironment,
    };
    const buildEnv = prepareProgramLocales({
      root: workspaceRoot,
      program: name,
      env,
      manifest,
      ownedSource,
    });
    const [command, args] = programLocaleCargoCommand(
      buildEnv,
      resolve(workspaceRoot, targetDirectory),
      name,
      [
        "build",
        "--locked",
        "--release",
        "--target",
        target,
        "--manifest-path",
        manifest,
        "--bin",
        name,
        jobs,
      ],
    );
    execFileSync(command, args, { cwd: workspaceRoot, env: buildEnv, stdio: "inherit" });
    verifyWasiGuest(
      resolve(programReleaseDirectory(name), `${name}.wasm`),
      verificationOptions(name),
    );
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

async function stageUtilitiesInParallel(names: readonly string[]): Promise<void> {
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

function isUtilityName(value: string | undefined): value is (typeof utilityNames)[number] {
  return value !== undefined && (utilityNames as readonly string[]).includes(value);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const stageFlag = process.argv.indexOf("--stage-one");
  if (stageFlag >= 0) {
    const name = process.argv[stageFlag + 1];
    if (!isUtilityName(name)) throw new Error(`Unknown utility program: ${name ?? ""}`);
    stageFamilyPrograms([name]);
  } else {
    buildUtilities();
    await stageUtilitiesInParallel(utilityNames);
  }
}
