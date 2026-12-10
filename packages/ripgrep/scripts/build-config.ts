import { resolve } from "node:path";
import { WASI_THREADS_TARGET, type WasiBuildRecipe } from "../../../tools/program-build-tools.ts";

export const packageRoot = resolve(import.meta.dirname, "..");
export const workspaceRoot = resolve(packageRoot, "../..");
export const waffleSourceRoot = resolve(workspaceRoot, "packages/waffle");
export const targetDirectory = ".build/ripgrep";
export const targetRoot = resolve(workspaceRoot, targetDirectory);
/** ripgrep searches with `--threads`, so it links the threads sysroot. */
export const ripgrepWasiTarget = WASI_THREADS_TARGET;
export const releaseDirectory = resolve(targetRoot, ripgrepWasiTarget, "release");
export const familyRecipe = {
  root: workspaceRoot,
  waffle: waffleSourceRoot,
  target: ripgrepWasiTarget,
} satisfies WasiBuildRecipe;
