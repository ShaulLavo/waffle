import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, test, setDefaultTimeout } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { socketGuest, scriptedSocket, bytes } from "./preview1-socket-support.js";
import { SubprocessBudget } from "./owned-subprocess.ts";
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts";

// Starts subprocesses or Workers that load Waffle's source: see subprocess-caps.ts.
setDefaultTimeout(SUBPROCESS_TEST_MS);

const sdk = process.env.WASI_SDK_PATH ?? "/work/cache/wasm-tools/wasi-sdk";
const sysroot =
  process.env.WASI_LIBC_SYSROOT_CACHE ?? "/work/cache/wasm-tools/bun-wasm-sysroot-patched";
const cached =
  process.env.WAFFLE_LIBC_FIXTURES && join(process.env.WAFFLE_LIBC_FIXTURES, "socket.wasm");
if (cached && !existsSync(cached)) throw Error("The libc fixture producer must build socket.wasm");
const available =
  !!cached ||
  (existsSync(join(sdk, "bin/clang")) && existsSync(join(sysroot, "lib/wasm32-wasip1/libc.a")));
let scratch: string | undefined;
let module: WebAssembly.Module;
// Only the uncached fixture compile spawns: 90 s inside the hook's 100 s share.
const budget = new SubprocessBudget("preview1-socket-libc.test.ts", 120_000);

// Waits only for the bounded compile; a group that did not retire keeps the scratch.
afterAll(() => budget.removeScratch(scratch), 30_000);
beforeAll(async () => {
  if (!available) return;
  let fixture = cached;
  if (!fixture) {
    scratch = mkdtempSync(
      join(process.env.WASI_LIBC_SCRATCH_ROOT ?? "/work/tmp", "waffle-n4-libc-"),
    );
    fixture = join(scratch, "socket.wasm");
    const compiled = await budget
      .child("socket fixture", 100_000)
      .run(
        [
          join(sdk, "bin/clang"),
          "--target=wasm32-wasip1",
          `--sysroot=${sysroot}`,
          "-O2",
          fileURLToPath(new URL("./fixtures/preview1-socket.c", import.meta.url)),
          "-o",
          fixture,
        ],
        { cwd: import.meta.dir, limitMs: 90_000 },
      );
    if (compiled.exitCode !== 0)
      throw new Error(`socket fixture compile failed\n${compiled.stderr}`);
  }
  module = new WebAssembly.Module(await Bun.file(fixture).arrayBuffer());
}, 120_000);

for (const nonblocking of [false, true])
  test.skipIf(!available)(
    `C socket I/O and moved preopen work with nonblocking=${nonblocking}`,
    async () => {
      const stream = scriptedSocket(false, true);
      const guest = await socketGuest({
        module,
        interactive: false,
        args: nonblocking ? ["socket", "3", "nonblock"] : ["socket", "3"],
        connect: async () => stream.stream,
      });
      try {
        expect(await guest.exit).toMatchObject({ type: "exit", code: 0 });
        expect(Buffer.concat(guest.output).toString()).toBe("waffle echo\n");
        expect(stream.writes).toEqual([bytes("waffle echo\n")]);
      } finally {
        await guest.close();
      }
    },
    // Hang cap only: network and guest worker startup starve on a loaded host.
    60_000,
  );
