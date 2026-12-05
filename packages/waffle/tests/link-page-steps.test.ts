import { expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LinkPageSteps } from "./link-page-steps.ts";
import { CHILD_LIMIT_MS, SUBPROCESS_TEST_MS } from "./subprocess-caps.ts";

test("a later browser never reports an earlier browser's page step", () => {
  const steps = new LinkPageSteps();
  expect(steps.report()).toBe("");
  const first = steps.begin("webkit");
  first.opened();
  first.observe("link step: relay dispose");
  expect(steps.report()).toBe("Last page step: webkit: relay dispose\n");
  steps.begin("invalid");
  expect(steps.report()).toBe("Last page step: invalid: page not opened\n");
  first.observe("link step: late console event");
  expect(steps.report()).toBe("Last page step: invalid: page not opened\n");
});

test("an opened page with no step and unrelated console lines say so", () => {
  const steps = new LinkPageSteps();
  const run = steps.begin("chromium");
  run.observe("relay dispose");
  expect(steps.report()).toBe("Last page step: chromium: page not opened\n");
  run.opened();
  run.observe("unrelated");
  expect(steps.report()).toBe("Last page step: chromium: no step reported\n");
});

test(
  "the link runner reports an engine that fails before its page opens",
  async () => {
    const scratch = await mkdtemp(join(tmpdir(), "wlink-"));
    try {
      const child = Bun.spawn(
        [process.execPath, join(import.meta.dir, "link-browser-runner.ts"), "invalid"],
        {
          env: { ...process.env, PROCESS_SCRATCH_ROOT: scratch },
          stdout: "pipe",
          stderr: "pipe",
          // A hung child is killed before the test's own cap, so the scratch cleanup still runs.
          timeout: CHILD_LIMIT_MS,
          killSignal: "SIGKILL",
        },
      );
      const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
      expect(code).toBe(1);
      expect(stderr).toContain("unknown browser invalid");
      expect(stderr).toEndWith("Last page step: invalid: page not opened\n");
      expect(await readdir(scratch)).toEqual([]);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  },
  SUBPROCESS_TEST_MS,
);
