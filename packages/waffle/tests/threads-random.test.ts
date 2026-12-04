import { fileURLToPath } from "node:url";
import { expect, setDefaultTimeout, test } from "bun:test";
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts";

setDefaultTimeout(SUBPROCESS_TEST_MS);

test("thread random_get copies bounded native random bytes into ordinary and shared guest memory", async () => {
  const child = Bun.spawn(
    ["bun", fileURLToPath(new URL("./threads-random-control.ts", import.meta.url))],
    {
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  try {
    const output = await new Response(child.stdout).text();
    const errors = await new Response(child.stderr).text();
    expect(await child.exited, errors).toBe(0);
    expect(JSON.parse(output)).toEqual({
      cases: ["shared", "ordinary"],
      calls: [65536, 65536, 1, 64, 64, 65536, 65536, 1, 64, 64],
    });
  } finally {
    child.kill();
    await child.exited;
  }
});
