import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/** Bundle `control` and the real kernel Worker for Node, run it, and return its last JSON line. */
async function runNodeControl(control: string): Promise<unknown> {
  const scratch = await mkdtemp(
    join(process.env.STORAGE_SCRATCH_ROOT ?? tmpdir(), "waffle-kernel-exit-node-"),
  );
  try {
    const build = await Bun.build({
      entrypoints: [
        join(import.meta.dir, `fixtures/${control}.ts`),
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
        join(scratch, `${control}.mjs`),
        pathToFileURL(join(scratch, "kernel-node-worker.mjs")).href,
      ],
      { encoding: "utf8", timeout: 30_000 },
    );
    expect(result.error).toBeUndefined();
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    return JSON.parse(result.stdout.trim().split("\n").at(-1)!);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

// A caller's deadline on the kernel's exit proof must not keep a host process alive: once the
// owned kernel Worker exits and only its proof is left, Node reaches `beforeExit` while the
// caller still waits.
test("a pending kernel exit proof does not keep Node alive", async () => {
  expect(await runNodeControl("kernel-exit-node-control")).toEqual({
    outcome: "pending",
  });
}, 60_000);

// The stopped kernel's exit lock never reaches the page under Node, and the re-check does not
// keep Node alive, so the thread's reported end must prompt the proof.
test("disposal settles in Node once the kernel thread ended", async () => {
  expect(await runNodeControl("kernel-dispose-node-control")).toEqual({
    outcome: "resolved",
    status: "disposed",
  });
}, 60_000);
