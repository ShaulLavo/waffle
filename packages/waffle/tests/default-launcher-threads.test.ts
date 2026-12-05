import { expect, test } from "bun:test";
import { createRuntime } from "../index.js";
import { defineProgramPackage, installPrograms } from "../programs/index.js";
import { guestModule, wait32 } from "./threads-guest-module.js";

const threaded = () =>
  guestModule({
    imports: [{ module: "wasi", name: "thread-spawn", params: [0x7f] }],
    initial: wait32(0),
  });

test("the default Preview 1 launcher's admission refuses a threaded image with ENOEXEC", async () => {
  const runtime = createRuntime();
  try {
    const source = threaded();
    await installPrograms(runtime, [
      defineProgramPackage({
        name: "threaded",
        programs: [{ path: "/bin/threaded", source: async () => source }],
      }),
    ]);
    const { exit } = await runtime.spawn("/bin/threaded", []).result;
    expect(exit).toEqual({ kind: "start-failed", code: 8, error: "ENOEXEC", status: null });
  } finally {
    await runtime.dispose();
  }
});
