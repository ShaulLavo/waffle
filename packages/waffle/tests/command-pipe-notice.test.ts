import { afterEach, expect, test } from "bun:test";
import { defineProgramPackage, installPrograms } from "../programs/index.js";
import { createRuntime, type Runtime } from "../runtime.js";
import { wasiCat } from "./fixtures/wasi-cat.js";

// A command's spawn reaches the process owner on its image's lane, which can overtake the
// page's control messages. Its stdin pipe is announced on the command image's attachment port
// and counted on that lane, so the owner's fence waits for the pipe's registration instead of
// refusing a pipe it was never told about.

const runtimes: Runtime[] = [];
afterEach(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.dispose();
});

test("a command's stdin pipe reaches the owner before the spawn that names it", async () => {
  const runtime = createRuntime();
  runtimes.push(runtime);
  await installPrograms(runtime, [
    defineProgramPackage({
      name: "cat",
      programs: [{ path: "/usr/bin/cat", source: async () => wasiCat() }],
    }),
  ]);
  for (let round = 0; round < 3; round++) {
    const input = new TextEncoder().encode(`round ${round}`);
    const result = await runtime.run("/usr/bin/cat", ["/dev/stdin"], { stdin: input });
    expect(result.exit).toEqual({ kind: "exited", code: 0, status: 0 });
    expect(new TextDecoder().decode(result.stdout.bytes)).toBe(`round ${round}`);
  }
}, 60_000);

test("a command spawn whose request body crosses the 1024-byte codec capacity echoes stdin", async () => {
  const runtime = createRuntime();
  runtimes.push(runtime);
  await installPrograms(runtime, [
    defineProgramPackage({
      name: "cat",
      programs: [{ path: "/usr/bin/cat", source: async () => wasiCat() }],
    }),
  ]);
  const result = await runtime.run("/usr/bin/cat", ["/dev/stdin"], {
    stdin: new TextEncoder().encode("hello"),
    env: { PAYLOAD: "x".repeat(949) },
  });
  expect(result.exit).toEqual({ kind: "exited", code: 0, status: 0 });
  expect(new TextDecoder().decode(result.stdout.bytes)).toBe("hello");
}, 60_000);
