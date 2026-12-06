import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";
import type { WasiGuestVerification } from "../../../tools/program-build-tools.ts";
import {
  createReceiptedWasiRecipe,
  expectedSjljCompileFlags,
  expectedSjljLinkFlags,
} from "../../../tools/wasi-sjlj-flags-fixture.ts";
import {
  buildFindutils,
  familyRecipe,
  packageRoot,
  programNames,
  releaseDirectory,
  targetDirectory,
  workspaceRoot,
  type Execute,
} from "./build-findutils.ts";

interface Call {
  command: string;
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

test("find and xargs use separate catalog transactions with exact bins, SjLj flags, and verification", (context) => {
  assert.equal(familyRecipe.root, workspaceRoot);
  assert.equal(familyRecipe.waffle, resolve(workspaceRoot, "packages/waffle"));
  const fixture = createReceiptedWasiRecipe();
  context.after(fixture.cleanup);
  const calls: Call[] = [];
  const execute: Execute = (command, args, options) => {
    calls.push({ command, args, cwd: options.cwd, env: options.env });
  };
  const checks: { path: string; options: WasiGuestVerification }[] = [];
  buildFindutils({
    recipe: fixture.recipe,
    execute,
    locales: ({ env, program }) => ({
      ...env,
      CARGO_TARGET_DIR: resolve(workspaceRoot, targetDirectory),
      WAFFLE_PROGRAM_LOCALE_INPUTS: program,
    }),
    verifier(path, options = {}) {
      checks.push({ path, options });
    },
  });
  assert.equal(calls.length, 2);
  const call = calls[0];
  assert.ok(call);
  assert.equal(call.command, "flock");
  assert.equal(call.cwd, workspaceRoot);
  assert.deepEqual(call.args.slice(5), [
    "build",
    "--locked",
    "--release",
    "--target",
    "wasm32-wasip1",
    "--manifest-path",
    resolve(packageRoot, "Cargo.toml"),
    "-j2",
    "-p",
    "waffle-findutils-source",
    "--bin",
    "find",
  ]);
  for (const invocation of calls) {
    const rustflags = invocation.env.CARGO_ENCODED_RUSTFLAGS?.split("\x1f") ?? [];
    assert.ok(rustflags.includes(`link-arg=${fixture.config.commandCwdObject}`));
    for (const flag of expectedSjljLinkFlags) {
      assert.ok(rustflags.includes(`link-arg=${flag}`), flag);
    }
    assert.equal(invocation.env.CC_wasm32_wasip1, fixture.config.linker);
    assert.ok(
      (invocation.env.CFLAGS_wasm32_wasip1 ?? "").includes(expectedSjljCompileFlags.join(" ")),
      invocation.env.CFLAGS_wasm32_wasip1,
    );
  }
  assert.deepEqual(
    checks,
    programNames.map((name) => ({
      path: resolve(releaseDirectory, `${name}.wasm`),
      options: { commandCwd: "shared" },
    })),
  );
});

test("xargs-only qualification does not rebuild the unchanged find guest", (context) => {
  const fixture = createReceiptedWasiRecipe();
  context.after(fixture.cleanup);
  const calls: (readonly string[])[] = [];
  const checks: { path: string; options: WasiGuestVerification }[] = [];
  buildFindutils({
    programs: ["xargs"],
    recipe: fixture.recipe,
    locales: ({ env, program }) => ({
      ...env,
      CARGO_TARGET_DIR: resolve(workspaceRoot, targetDirectory),
      WAFFLE_PROGRAM_LOCALE_INPUTS: program,
    }),
    execute(_command, args) {
      calls.push(args.slice());
    },
    verifier(path, options = {}) {
      checks.push({ path, options });
    },
  });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]?.slice(-2), ["--bin", "xargs"]);
  assert.equal(calls[0]?.includes("find"), false);
  assert.deepEqual(checks, [
    { path: resolve(releaseDirectory, "xargs.wasm"), options: { commandCwd: "shared" } },
  ]);
});
