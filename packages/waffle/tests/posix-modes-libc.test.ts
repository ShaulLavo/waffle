import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { portablePosixModeCases } from "./fixtures/posix-modes-expected.js";
import { posixModeMismatches, runPosixModeCases } from "./posix-modes-runtime.js";

// The posix-modes C program, built by `bun run test:libc` against the patched sysroot and
// natively, through real Waffle Workers and on Linux.
const fixtures = process.env.WAFFLE_LIBC_FIXTURES;
const scratch = process.env.WASI_LIBC_SCRATCH_ROOT ?? "/work/tmp";

describe.skipIf(!fixtures)("shared libc file modes, umask, identity and mkstemp", () => {
  test("every case prints its expected lines on real Waffle Workers", async () => {
    const source = new Uint8Array(
      await Bun.file(join(fixtures!, "posix-modes.wasm")).arrayBuffer(),
    );
    const preview1 = new URL("../browser/preview1-worker.ts", import.meta.url).href;
    const runs = await runPosixModeCases(source, preview1, {
      fs: new URL("../browser/fs-worker.ts", import.meta.url),
    });
    expect(posixModeMismatches(runs)).toEqual([]);
  }, 120_000);

  test.skipIf(process.platform !== "linux")(
    "the portable cases print the same lines natively on Linux",
    () => {
      for (const [name, expected] of Object.entries(portablePosixModeCases)) {
        const directory = mkdtempSync(join(scratch, "waffle-posix-modes-"));
        try {
          const native = join(fixtures!, "posix-modes-native");
          const result = spawnSync(
            "sh",
            ["-c", 'umask 022 && exec "$0" "$@"', native, name, directory],
            {
              encoding: "utf8",
              timeout: 30_000,
            },
          );
          expect(result.status).toBe(0);
          expect(result.stdout.split("\n").filter(Boolean)).toEqual(Array.from(expected));
        } finally {
          rmSync(directory, { recursive: true, force: true });
        }
      }
    },
  );
});
