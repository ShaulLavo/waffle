import { resolve } from "node:path"
import { wasiTarget, type WasiBuildRecipe } from "../../../tools/program-build-tools.ts"
import { programTarget } from "./programs.ts"

export const packageRoot = resolve(import.meta.dirname, "..")
export const workspaceRoot = resolve(packageRoot, "../..")
export const waffleSourceRoot = resolve(workspaceRoot, "packages/waffle")
export const targetDirectory = ".build/coreutils"
export const releaseDirectory = resolve(workspaceRoot, targetDirectory, wasiTarget, "release")
export const familyRecipe = {
  root: workspaceRoot,
  waffle: waffleSourceRoot,
} satisfies WasiBuildRecipe

/** The release directory of the triple `name` links; threaded programs build beside the rest. */
export function programReleaseDirectory(name: string, root = workspaceRoot): string {
  return resolve(root, targetDirectory, programTarget(name), "release")
}
