import { expect } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const fixtures = join(import.meta.dir, "../fixtures");

/**
 * Bundle the `control` fixture and its `worker` fixture for Node, run the control with the
 * worker's URL and `args`, and return its last JSON line. The timeout only catches a hang.
 */
export async function runNodeControl(
  control: string,
  worker: string,
  args: readonly string[] = [],
): Promise<unknown> {
  const scratch = await mkdtemp(
    join(process.env.STORAGE_SCRATCH_ROOT ?? tmpdir(), `waffle-${control}-`),
  );
  try {
    const build = await Bun.build({
      entrypoints: [join(fixtures, `${control}.ts`), join(fixtures, `${worker}.ts`)],
      outdir: scratch,
      naming: "[name].mjs",
      target: "node",
      format: "esm",
    });
    if (!build.success) throw new AggregateError(build.logs, `${control} fixture build failed`);
    const result = spawnSync(
      "node",
      [join(scratch, `${control}.mjs`), pathToFileURL(join(scratch, `${worker}.mjs`)).href].concat(
        args,
      ),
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
