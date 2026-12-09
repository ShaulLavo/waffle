import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { wasiTarget, type WasiBuildRecipe } from "../../../tools/program-build-tools.ts";

export const packageRoot = resolve(import.meta.dirname, "..");
export const workspaceRoot = resolve(packageRoot, "../..");
export const targetDirectory = ".build/awk";
export const releaseDirectory = resolve(workspaceRoot, targetDirectory, wasiTarget, "release");
export const familyRecipe = {
  root: workspaceRoot,
  waffle: resolve(workspaceRoot, "packages/waffle"),
} satisfies WasiBuildRecipe;

/**
 * Absolute scratch parent for builds, harnesses and the oracle, like the other family build
 * scripts. Absolute, so child commands running in another directory see the same location.
 */
export function scratchRoot(): string {
  return resolve(
    process.env.AWK_SCRATCH_ROOT ?? process.env.RUNNER_TEMP ?? process.env.TMPDIR ?? tmpdir(),
  );
}
