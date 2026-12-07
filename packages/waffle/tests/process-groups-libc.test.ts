import { describe, expect, test } from "bun:test";
import { runLibcGuestFixture } from "./libc-guest-runner.js";

// The patched libc's getpgrp, setsid, setpgid, getsid, kill and killpg through the real runtime,
// broker and Workers. tooling/test-wasi-libc.ts builds tests/fixtures/process-groups-guest.c.
const fixtures = process.env.WAFFLE_LIBC_FIXTURES;

describe.skipIf(!fixtures)("patched libc process groups (bun run test:libc)", () => {
  test("getpgrp, setsid, setpgid and group kill", async () => {
    const { exit, stdout } = await runLibcGuestFixture(
      fixtures!,
      "process-groups.wasm",
      "/bin/process-groups",
      4096,
    );
    expect(new TextDecoder().decode(stdout.bytes)).toBe("process-groups: ok\n");
    expect(exit).toMatchObject({ kind: "exited", code: 0 });
  }, 30_000);
});
