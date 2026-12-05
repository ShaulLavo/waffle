import { expect, test, setDefaultTimeout } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts";

// Starts subprocesses or Workers that load Waffle's source: see subprocess-caps.ts.
setDefaultTimeout(SUBPROCESS_TEST_MS);

const CHILD_HANG_CAP_MS = 60_000;

test("actual Node Worker return releases SDK controller closures with the original eight-turn GC bound", async () => {
  const directory = await mkdtemp(
    join(process.env.PROCESS_SCRATCH_ROOT ?? tmpdir(), "waffle-root-return-"),
  );
  let child: ReturnType<typeof Bun.spawn> | undefined;
  try {
    const output = join(directory, "root-return-gc.mjs");
    const built = await Bun.build({
      entrypoints: [join(import.meta.dir, "fixtures/root-return-gc.ts")],
      target: "node",
    });
    expect(built.success).toBe(true);
    await Bun.write(output, built.outputs[0]!);
    const deadline = AbortSignal.timeout(CHILD_HANG_CAP_MS);
    // Keep the fixture in the process Bun can kill at the deadline.
    const running = Bun.spawn(["node", "--expose-gc", "--test", "--test-isolation=none", output], {
      stdout: "pipe",
      stderr: "pipe",
      signal: deadline,
      killSignal: "SIGKILL",
    });
    child = running;
    const [stdout, stderr, status] = await Promise.all([
      new Response(running.stdout).text(),
      new Response(running.stderr).text(),
      running.exited,
    ]);
    if (deadline.aborted && running.signalCode === "SIGKILL") {
      throw new Error(
        `Node Worker GC child timed out after ${CHILD_HANG_CAP_MS} ms\nstdout:\n${stdout}\nstderr:\n${stderr}`,
      );
    }
    expect({ status, stdout, stderr }).toMatchObject({ status: 0, stderr: "" });
  } finally {
    child?.kill();
    await child?.exited;
    await rm(directory, { recursive: true, force: true });
  }
}, 90_000);
