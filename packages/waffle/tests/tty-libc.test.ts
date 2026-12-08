import { describe, expect, test } from "bun:test";
import { runLibcGuestFixture } from "./libc-guest-runner.js";

// The patched libc's POSIX TTY/PTY surface and devfs device paths through the real runtime,
// broker, and Workers (both C conformance and Rust layout round-trip).
const fixtures = process.env.WAFFLE_LIBC_FIXTURES;

describe.skipIf(!fixtures)("patched libc TTY & PTY surface (bun run test:libc)", () => {
  test("C conformance: termios, winsize, openpty, echo, ttyname, /dev/tty, /dev/pts, locked peer, tcsetpgrp, login_tty", async () => {
    const { exit, stdout, stderr } = await runLibcGuestFixture(
      fixtures!,
      "tty-libc.wasm",
      "/bin/tty-libc",
    );
    expect(new TextDecoder().decode(stderr.bytes)).toBe("");
    expect(exit).toMatchObject({ kind: "exited", code: 0 });
    expect(new TextDecoder().decode(stdout.bytes)).toBe("tty-libc: ok\n");
  }, 30_000);

  test("C mini job-control shell: ^Z/SIGTSTP, WUNTRACED/WCONTINUED, bg tcsetpgrp, SIGTTIN/SIGTTOU, fg restart, caught EINTR handlers", async () => {
    const { exit, stdout, stderr } = await runLibcGuestFixture(
      fixtures!,
      "job-control-shell.wasm",
      "/bin/job-control-shell",
    );
    expect(new TextDecoder().decode(stderr.bytes)).toBe("");
    expect(exit).toMatchObject({ kind: "exited", code: 0 });
    expect(new TextDecoder().decode(stdout.bytes)).toBe("job-control-shell: ok\n");
  }, 30_000);

  test("Rust layout and live runtime round-trip for struct termios (60 B) and struct winsize (8 B)", async () => {
    const { exit, stdout, stderr } = await runLibcGuestFixture(
      fixtures!,
      "tty-rust-layout.wasm",
      "/bin/tty-rust-layout",
    );
    expect(new TextDecoder().decode(stderr.bytes)).toBe("");
    expect(exit).toMatchObject({ kind: "exited", code: 0 });
    expect(new TextDecoder().decode(stdout.bytes)).toBe("tty-rust-layout: ok\n");
  }, 30_000);
});
