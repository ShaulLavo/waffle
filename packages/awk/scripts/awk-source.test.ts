import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { test } from "node:test";

const root = resolve(import.meta.dirname, "..");
import { sourceLock as lock } from "./source-lock.ts";
import { buildAwkWasi } from "./build-awk.ts";
import {
  createReceiptedWasiRecipe,
  expectedSjljCompileFlags,
  expectedSjljLinkFlags,
} from "../../../tools/wasi-sjlj-flags-fixture.ts";
import type { WasiGuestVerification } from "../../../tools/program-build-tools.ts";

test("awk source receipt is pinned to the authoritative archive", () => {
  assert.equal(lock.upstream.revision, "5739fd79bcfc75ba7526773d0cf634521f8aca3c");
  assert.equal(
    lock.upstream.archiveSha256,
    "14b636bec87f5817012d883b9b318e808eee28881a7b4388f92ef6b5f940d7ef",
  );
  const license = readFileSync(resolve(root, "LICENSE"));
  assert.equal(createHash("sha256").update(license).digest("hex"), lock.upstream.licenseSha256);
});

test("WASI adaptation is an explicit patch", () => {
  const patch = readFileSync(resolve(root, "patches/wasi-unsupported-ops.patch"));
  const patchText = patch.toString();
  assert.match(patchText, /system is unavailable on the Waffle WASI guest/);
  assert.match(patchText, /command pipes are unavailable on the Waffle WASI guest/);
  assert.doesNotMatch(patchText, /getenv\("PWD"\)|\bchdir\s*\(/);
  const recipe: unknown = JSON.parse(readFileSync(resolve(root, "build-recipe.json"), "utf8"));
  assert.ok(
    recipe &&
      typeof recipe === "object" &&
      "patch" in recipe &&
      recipe.patch &&
      typeof recipe.patch === "object" &&
      "sha256" in recipe.patch,
  );
  assert.equal(createHash("sha256").update(patch).digest("hex"), recipe.patch.sha256);
});

test("WASI build retains real setjmp and uses the shared verifier before name stripping", () => {
  const build = readFileSync(resolve(root, "scripts/build-awk.ts"), "utf8");
  assert.ok(build.includes("wasiBuildConfiguration(familyRecipe, { commandCwd: true })"));
  assert.ok(build.includes('{ sdk: config.sdk, commandCwd: "shared" },\n    undefined,\n    { prepare: wafflifyPreparation },'));
});

test("WASI compile and link execution carries the shared exnref setjmp flags", (context) => {
  const fixture = createReceiptedWasiRecipe();
  context.after(fixture.cleanup);
  const calls: Array<{ command: string; args: readonly string[]; cwd: string }> = [];
  const checks: Array<{ path: string; options: WasiGuestVerification | undefined }> = [];
  const releaseDir = resolve(fixture.root, "out");
  const guest = buildAwkWasi("/src", {
    recipe: fixture.recipe,
    releaseDir,
    execute(command, args, cwd) {
      calls.push({ command, args, cwd });
    },
    verifier(path, options) {
      checks.push({ path, options });
    },
  });
  assert.equal(guest, resolve(releaseDir, "awk.wasm"));
  assert.equal(calls.length, 2);
  assert.equal(calls[0]?.command, "flock");
  assert.equal(calls[0]?.cwd, fixture.root);
  const compileCall = calls[1];
  assert.ok(compileCall);
  assert.equal(compileCall.command, fixture.config.linker);
  assert.equal(compileCall.cwd, "/src");
  const firstSource = compileCall.args.indexOf("main.c");
  const compile = compileCall.args.indexOf(expectedSjljCompileFlags[0]);
  assert.ok(compile >= 0 && compile < firstSource);
  assert.deepEqual(
    compileCall.args.slice(compile, compile + expectedSjljCompileFlags.length),
    Array.from(expectedSjljCompileFlags),
  );
  assert.deepEqual(
    compileCall.args.slice(-expectedSjljLinkFlags.length - 1),
    Array.from<string>(expectedSjljLinkFlags).concat(["-lm"]),
  );
  assert.ok(compileCall.args.includes(fixture.config.commandCwdObject));
  assert.deepEqual(checks, [
    { path: guest, options: { sdk: fixture.sdk, commandCwd: "shared" } },
  ]);
});
