import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { createRuntime } from "../runtime.js";

// The patched libc's getpgrp, setsid, setpgid, getsid, kill and killpg through the real runtime,
// broker and Workers. tooling/test-wasi-libc.ts builds tests/fixtures/process-groups-guest.c.
const fixtures = process.env.WAFFLE_LIBC_FIXTURES;
const program = "/bin/process-groups";

describe.skipIf(!fixtures)("patched libc process groups (bun run test:libc)", () => {
  test("getpgrp, setsid, setpgid and group kill", async () => {
    const source = new Uint8Array(
      await Bun.file(join(fixtures!, "process-groups.wasm")).arrayBuffer(),
    );
    const runtime = createRuntime({
      workers: {
        fs: new URL("../browser/fs-worker.ts", import.meta.url),
        processOwner: new URL("../browser/process-owner-worker.ts", import.meta.url),
      },
      filesystem: { storage: "memory" },
    });
    try {
      runtime.registerAdapter("libc", (context, service) =>
        service.launchWorker(context, {
          worker: new URL("../browser/preview1-worker.ts", import.meta.url).href,
          request: {
            module: context.module,
            args: context.request.argv,
            env: context.request.env,
            interruptible: context.interruptible,
          },
        }),
      );
      runtime.registerProgram(program, { adapter: "libc", source });
      await runtime.filesystem.writeFile(program, source, { mode: 0o755 });
      const { exit, stdout } = await runtime.run(program, [], { stdout: { limitBytes: 4096 } });
      expect(new TextDecoder().decode(stdout.bytes)).toBe("process-groups: ok\n");
      expect(exit).toMatchObject({ kind: "exited", code: 0 });
    } finally {
      await runtime.dispose();
    }
  }, 30_000);
});
