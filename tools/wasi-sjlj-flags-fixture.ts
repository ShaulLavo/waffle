import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import {
  wasiBuildConfiguration,
  wasiTarget,
  type WasiBuildRecipe,
} from "./program-build-tools.ts";

/**
 * The exnref setjmp/longjmp flags every C and Rust WASI producer must pass, written out
 * independently of the shared recipe so that dropping one from the recipe fails its tests.
 */
export const expectedSjljCompileFlags = [
  "-mllvm",
  "-wasm-enable-sjlj",
  "-mllvm",
  "-wasm-use-legacy-eh=false",
] as const;

export const expectedSjljLinkFlags = [
  "-Wl,-mllvm,-wasm-enable-sjlj",
  "-Wl,-mllvm,-wasm-use-legacy-eh=false",
  "-lsetjmp",
] as const;

const workspaceRoot = resolve(import.meta.dirname, "..");
const defaultSysrootLibraries = [
  "libc.a",
  "waffle-command-cwd.o",
  "waffle-process.o",
  "waffle-locks.o",
  "waffle-fork.o",
  "waffle-sockets.o",
] as const;

export interface ReceiptedWasiRecipeOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly extraLibraries?: readonly string[];
}

/**
 * Temporary wasi-sdk 34.0 + pre-receipted patched sysroot so producer route tests exercise
 * the real `wasiBuildConfiguration` and `wasiBuildEnvironment` without building wasi-libc.
 */
export function createReceiptedWasiRecipe(options: ReceiptedWasiRecipeOptions = {}) {
  const configured = process.env.RUNNER_TEMP ?? process.env.TMPDIR ?? "/work/tmp";
  const scratchParent = existsSync(configured) ? configured : tmpdir();
  mkdirSync(scratchParent, { recursive: true });
  const root = mkdtempSync(resolve(scratchParent, "waffle-wasi-recipe-"));
  const sdk = resolve(root, "sdk");
  mkdirSync(sdk, { recursive: true });
  writeFileSync(resolve(sdk, "VERSION"), "34.0\nwasi-libc: 2e6fb9d8ee0c\n");
  const recipe: WasiBuildRecipe = {
    root,
    waffle: resolve(workspaceRoot, "packages/waffle"),
    env: { ...process.env, ...options.env, WASI_SDK_PATH: sdk },
  };
  const config = wasiBuildConfiguration(recipe, { commandCwd: true });
  const libDir = resolve(config.sysroot, "lib", wasiTarget);
  mkdirSync(libDir, { recursive: true });
  const libraries = (defaultSysrootLibraries as readonly string[]).concat(
    options.extraLibraries ?? [],
  );
  for (const name of libraries) writeFileSync(resolve(libDir, name), `fixture ${name}`);
  writeFileSync(resolve(config.directory, "recipe.sha256"), config.identity);
  return {
    root,
    sdk,
    recipe,
    config,
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}
