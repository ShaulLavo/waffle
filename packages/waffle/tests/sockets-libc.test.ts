import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { NetConnectError } from "../browser/net/outbound.js";
import { createRuntime } from "../runtime.js";
import { runLibcGuestFixture } from "./libc-guest-runner.js";

// The patched libc's POSIX sockets surface (patches/wasi-libc/sockets.patch + waffle-sockets.o)
// through the real runtime, broker, and Workers. tooling/test-wasi-libc.ts builds the fixtures.
const fixtures = process.env.WAFFLE_LIBC_FIXTURES;

describe.skipIf(!fixtures)("patched libc POSIX sockets (bun run test:libc)", () => {
  test("TCP IPv4/IPv6, AF_UNIX path & abstract, socketpair, non-blocking connect + SO_ERROR, MSG_NOSIGNAL, and SOCK_CLOEXEC/SOCK_NONBLOCK across spawn/exec", async () => {
    const { exit, stdout, stderr } = await runLibcGuestFixture(
      fixtures!,
      "libc-sockets.wasm",
      "/bin/libc-sockets",
      8192,
    );
    expect(new TextDecoder().decode(stderr.bytes)).toBe("");
    expect(new TextDecoder().decode(stdout.bytes)).toBe("libc-sockets: ok\n");
    expect(exit).toMatchObject({ kind: "exited", code: 0 });
  }, 60_000);

  test("non-blocking outbound connect returns EINPROGRESS, wakes poll(POLLOUT), and clears sticky SO_ERROR", async () => {
    const source = new Uint8Array(
      await Bun.file(join(fixtures!, "libc-sockets.wasm")).arrayBuffer(),
    );
    const runtime = createRuntime({
      workers: {
        fs: new URL("../browser/fs-worker.ts", import.meta.url),
        processOwner: new URL("../browser/process-owner-worker.ts", import.meta.url),
      },
      filesystem: { storage: "memory" },
    });
    try {
      runtime.registerAdapter("libc-net", (context, service) =>
        service.launchWorker(context, {
          worker: new URL("../browser/preview1-worker.ts", import.meta.url).href,
          networkConnect: async () => {
            await new Promise((resolve) => setTimeout(resolve, 15));
            throw new NetConnectError("ECONNREFUSED", "refused");
          },
          request: {
            module: context.module,
            args: context.request.argv,
            env: context.request.env,
            interruptible: context.interruptible,
          },
        }),
      );
      runtime.registerProgram("/bin/libc-sockets", { adapter: "libc-net", source });
      await runtime.filesystem.writeFile("/bin/libc-sockets", source, { mode: 0o755 });
      const { exit, stdout, stderr } = await runtime.run(
        "/bin/libc-sockets",
        ["--outbound-nonblock"],
        { stdout: { limitBytes: 4096 }, stderr: { limitBytes: 4096 } },
      );
      expect(new TextDecoder().decode(stderr.bytes)).toBe("");
      expect(new TextDecoder().decode(stdout.bytes)).toBe("libc-sockets-outbound: ok\n");
      expect(exit).toMatchObject({ kind: "exited", code: 0 });
    } finally {
      await runtime.dispose();
    }
  }, 60_000);

  test("opt-in linkage & --gc-sections strip unused runtime_net imports", () => {
    const stock = new WebAssembly.Module(readFileSync(join(fixtures!, "libc-sockets-stock.wasm")));
    expect(
      WebAssembly.Module.imports(stock).filter((entry) => entry.module === "runtime_net"),
    ).toEqual([]);

    const unused = new WebAssembly.Module(
      readFileSync(join(fixtures!, "libc-sockets-gc-unused.wasm")),
    );
    expect(
      WebAssembly.Module.imports(unused).filter((entry) => entry.module === "runtime_net"),
    ).toEqual([]);

    const pairOnly = new WebAssembly.Module(
      readFileSync(join(fixtures!, "libc-sockets-pair-only.wasm")),
    );
    const pairNetImports = WebAssembly.Module.imports(pairOnly)
      .filter((entry) => entry.module === "runtime_net")
      .map((entry) => entry.name)
      .toSorted();
    expect(pairNetImports).toEqual(["recv", "send", "socketpair"]);
  });
});
