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

  test("nonblocking multi-frame read() and readv() dispatch handled SIGUSR1 on post-frame-1 cancellation", async () => {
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
    const SIGUSR1 = 10;
    const WINDOW = 1 << 20;
    const FRAME = 65_536;
    let ctrlController: ReadableStreamDefaultController<Uint8Array> | undefined;
    let signalGuest: ((sig: number) => Promise<void>) | undefined;

    function createDataStream(tag: number, ready: number, ack: number, port: number) {
      let pulls = 0;
      let sigStarted = false;
      let sigDone = false;
      return {
        remote: { address: "198.51.100.42", port, family: "IPv4" as const },
        readable: new ReadableStream<Uint8Array>({
          pull(controller) {
            pulls += 1;
            if (pulls === 1) {
              controller.enqueue(new Uint8Array(WINDOW).fill(tag));
              return;
            }
            if (pulls === 2) {
              // All 1 MiB is now queued in the endpoint; notify guest and park deliver() on credit.
              ctrlController?.enqueue(new Uint8Array([ready]));
              controller.enqueue(new Uint8Array([tag]));
              return;
            }
            // pull >= 3 runs only after Frame 1 called consumed(65536); fire SIGUSR1 now and
            // keep feeding frames until signal delivery resolves so read/readv cannot drain early.
            if (!sigStarted) {
              sigStarted = true;
              void signalGuest?.(SIGUSR1).then(() => {
                sigDone = true;
                ctrlController?.enqueue(new Uint8Array([ack]));
              });
            }
            if (!sigDone) {
              controller.enqueue(new Uint8Array(FRAME).fill(tag));
            }
          },
        }),
        writable: new WritableStream<Uint8Array>(),
      };
    }

    try {
      runtime.registerAdapter("libc-net-nb", (context, service) =>
        service.launchWorker(context, {
          worker: new URL("../browser/preview1-worker.ts", import.meta.url).href,
          networkConnect: async (target) => {
            if (target.port === 9001) {
              return {
                remote: { address: "198.51.100.42", port: 9001, family: "IPv4" as const },
                readable: new ReadableStream<Uint8Array>({
                  start(controller) {
                    ctrlController = controller;
                  },
                }),
                writable: new WritableStream<Uint8Array>(),
              };
            }
            if (target.port === 9002) return createDataStream(0x61, 0x31, 0x41, 9002);
            if (target.port === 9003) return createDataStream(0x62, 0x32, 0x42, 9003);
            throw new NetConnectError("ECONNREFUSED", "unexpected port");
          },
          request: {
            module: context.module,
            args: context.request.argv,
            env: context.request.env,
            interruptible: context.interruptible,
          },
        }),
      );
      runtime.registerProgram("/bin/libc-sockets", { adapter: "libc-net-nb", source });
      await runtime.filesystem.writeFile("/bin/libc-sockets", source, { mode: 0o755 });
      const handle = runtime.spawn("/bin/libc-sockets", ["--outbound-nonblock-read-signal"], {
        stdout: { limitBytes: 4096 },
        stderr: { limitBytes: 4096 },
      });
      signalGuest = (sig) => handle.signal(sig);
      const { exit, stdout, stderr } = await handle.result;
      expect(new TextDecoder().decode(stderr.bytes)).toBe("");
      expect(new TextDecoder().decode(stdout.bytes)).toBe("libc-sockets-nb-read-signal: ok\n");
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
