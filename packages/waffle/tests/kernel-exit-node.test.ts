import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

// A caller's deadline on the kernel's exit proof must not keep a host process alive: once the
// owned kernel Worker exits and only its proof is left, Node reaches `beforeExit` while the
// caller still waits.

test("a pending kernel exit proof does not keep Node alive", async () => {
  const scratch = await mkdtemp(
    join(process.env.STORAGE_SCRATCH_ROOT ?? tmpdir(), "waffle-kernel-exit-node-"),
  );
  try {
    const build = await Bun.build({
      entrypoints: [
        join(import.meta.dir, "fixtures/kernel-exit-node-control.ts"),
        join(import.meta.dir, "fixtures/kernel-node-worker.ts"),
      ],
      outdir: scratch,
      naming: "[name].mjs",
      target: "node",
      format: "esm",
    });
    if (!build.success) throw new AggregateError(build.logs, "kernel exit fixture build failed");
    const result = spawnSync(
      "node",
      [
        join(scratch, "kernel-exit-node-control.mjs"),
        pathToFileURL(join(scratch, "kernel-node-worker.mjs")).href,
      ],
      { encoding: "utf8", timeout: 30_000 },
    );
    expect(result.error).toBeUndefined();
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout.trim().split("\n").at(-1)!)).toEqual({ outcome: "pending" });
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}, 60_000);
