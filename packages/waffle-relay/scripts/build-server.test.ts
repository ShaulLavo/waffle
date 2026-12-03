// Runs in the relay-server CI job, which has the pinned Rust toolchain.
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { cargoBuild } from "./build-server.ts";

function cargoTargetDirectory(build: ReturnType<typeof cargoBuild>): string {
  const metadata = Bun.spawnSync(
    ["cargo", "metadata", "--format-version", "1", "--no-deps", "--locked"],
    { cwd: build.cwd, env: build.env },
  );
  expect(metadata.exitCode, metadata.stderr.toString()).toBe(0);
  const parsed: unknown = JSON.parse(metadata.stdout.toString());
  if (typeof parsed !== "object" || parsed === null || !("target_directory" in parsed))
    throw new Error("cargo metadata has no target_directory");
  return String(parsed.target_directory);
}

test("Cargo and the producer resolve a relative CARGO_TARGET_DIR from the caller's directory", () => {
  const caller = mkdtempSync(join(tmpdir(), "waffle-relay-producer-"));
  try {
    const target = "x86_64-unknown-linux-musl";
    const env = { ...process.env, CARGO_TARGET_DIR: "relative-target" };
    const build = cargoBuild(["--target", target], env, caller);
    const expected = join(caller, "relative-target");
    expect(cargoTargetDirectory(build)).toBe(expected);
    expect(build.binary).toBe(join(expected, target, "release", "waffle-relay"));
  } finally {
    rmSync(caller, { recursive: true, force: true });
  }
});

test("without CARGO_TARGET_DIR the binary lands in server/target", () => {
  const env = { ...process.env };
  delete env.CARGO_TARGET_DIR;
  const build = cargoBuild([], env, tmpdir());
  expect(cargoTargetDirectory(build)).toBe(join(build.cwd, "target"));
  expect(build.binary).toBe(join(build.cwd, "target", "release", "waffle-relay"));
});
