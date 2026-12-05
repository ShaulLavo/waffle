import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

const fixture = fileURLToPath(new URL("./fixtures/group-state-load.ts", import.meta.url));

// Its own process: any earlier test file in this one may already have loaded group state.
test("group state loads with the first group plan a page prepares, not with the process implementation", async () => {
  const child = Bun.spawn([process.execPath, fixture], {
    stdout: "pipe",
    stderr: "pipe",
    timeout: 20_000,
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  expect(code, stderr).toBe(0);
  expect(JSON.parse(stdout)).toEqual({
    runtime: false,
    firstSpawn: false,
    linkEntry: false,
    groupPlan: true,
  });
}, 30_000);
