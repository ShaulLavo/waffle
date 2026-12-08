import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { commandProcessImports, stockRuntimeFs } from "../../../tools/program-wasi-command.ts";
import { Wasi } from "../core/wasi.js";
import { createRuntime } from "../runtime.ts";
import { defineProgramPackage, installPrograms } from "../programs/index.ts";
import { runSignalCases, runtimeSignalCases } from "./signal-libc-runtime.ts";
import { TestVfs } from "./vfs-test-fs.js";

const fixtures = process.env.WAFFLE_LIBC_FIXTURES;
const SIGUSR1 = 10;
const SIGTERM = 15;
const MODE_IGNORE = 1;
const MODE_HANDLE = 2;
const MODE_RAISE = 3;
const MODE_QUERY = 5;
const EBADF = 8;
const EIO = 29;
const ENOSYS = 52;
const WIRE_DOMAIN_INET4 = 1;
const ACCEPTED_FD = 42;
const LISTEN_FD = 41;

function writeWireInet4(mem: ArrayBuffer, ptr: number, lenPtr: number): void {
  const view = new DataView(mem, ptr >>> 0, 8);
  view.setUint8(0, WIRE_DOMAIN_INET4);
  view.setUint8(1, 0);
  view.setUint16(2, 4242, false);
  view.setUint8(4, 127);
  view.setUint8(5, 0);
  view.setUint8(6, 0);
  view.setUint8(7, 1);
  new DataView(mem, lenPtr >>> 0, 4).setUint32(0, 8, true);
}

// tests/fixtures/signal-guest.c through one real runtime: each case prints and ends as it does
// natively on Linux. abort-guest.c linked as a Waffle command ends with SIGABRT.
// `bun run test:libc` builds the guests and runs this file.
test.skipIf(!fixtures)(
  "signal guest matches Linux on real runtime Workers",
  async () => {
    const read = (name: string) => new Uint8Array(readFileSync(join(fixtures!, name)));
    const guests = { signals: read("signal-guest.wasm"), abortCommand: read("abort-command.wasm") };
    const expected = runtimeSignalCases.map(({ name, stdout, end }) => ({ name, stdout, end }));
    expect(await runSignalCases(guests)).toEqual(expected);
  },
  120_000,
);

test.skipIf(!fixtures)(
  "s1b-signal-dispatch fixture matches Linux oracle on real runtime Workers",
  async () => {
    const bytes = new Uint8Array(readFileSync(join(fixtures!, "s1b-signal-dispatch.wasm")));
    const expected = readFileSync(
      join(import.meta.dir, "fixtures/s1b-signal-dispatch.expected"),
      "utf8",
    );
    const runtime = createRuntime({
      filesystem: { storage: "memory" },
      workers: {
        fs: new URL("../browser/fs-worker.ts", import.meta.url),
        processOwner: new URL("../browser/process-owner-worker.ts", import.meta.url),
        preview1: new URL("../browser/preview1-worker.ts", import.meta.url),
        notification: new URL("../browser/notification-worker.ts", import.meta.url),
      },
    });
    try {
      await installPrograms(runtime, [
        defineProgramPackage({
          name: "s1b-fixture",
          programs: [{ path: "/bin/s1b-signal-dispatch", source: async () => bytes }],
        }),
      ]);
      const result = await runtime.run("/bin/s1b-signal-dispatch", [], { deadlineMs: 30_000 });
      expect(new TextDecoder().decode(result.stderr.bytes)).toBe("");
      expect(result.exit).toEqual({ kind: "exited", code: 0, status: 0 });
      expect(new TextDecoder().decode(result.stdout.bytes)).toBe(expected);
    } finally {
      await runtime.dispose();
    }
  },
  120_000,
);

test.skipIf(!fixtures)(
  "Wasm binary export/import hygiene: __waffle_signal_dispatch and claim_signal present only on sigaction guests",
  () => {
    const inspect = (name: string) => {
      const mod = new WebAssembly.Module(readFileSync(join(fixtures!, name)));
      return {
        imports: WebAssembly.Module.imports(mod).map((e) => `${e.module}.${e.name}`),
        exports: WebAssembly.Module.exports(mod).map((e) => `${e.kind}:${e.name}`),
      };
    };

    for (const positive of ["signal-guest.wasm", "s1b-signal-dispatch.wasm"]) {
      const info = inspect(positive);
      expect(info.exports).toContain("function:__waffle_signal_dispatch");
      expect(info.imports).toContain("runtime_proc.claim_signal");
      expect(info.imports).toContain("runtime_proc.signal");
      expect(info.imports).toContain("runtime_proc.signal_mask");
    }
    expect(inspect("s1b-signal-dispatch.wasm").imports).toContain("runtime_proc.sigsuspend");

    for (const negative of [
      "stock.wasm",
      "abort-guest.wasm",
      "abort-command.wasm",
      "kill-only.wasm",
    ]) {
      const info = inspect(negative);
      expect(info.exports).not.toContain("function:__waffle_signal_dispatch");
      expect(info.imports).not.toContain("runtime_proc.claim_signal");
      expect(info.imports).not.toContain("runtime_proc.sigsuspend");
    }
  },
);

function stubMissingImports(
  module: WebAssembly.Module,
  namespaces: Record<string, Record<string, (...args: number[]) => number>>,
): void {
  for (const imp of WebAssembly.Module.imports(module)) {
    const ns = namespaces[imp.module];
    if (!ns || Object.hasOwn(ns, imp.name)) continue;
    ns[imp.name] = () => -ENOSYS;
  }
}

test.skipIf(!fixtures)(
  "I11 rollback: failed sigaction(HANDLE) restores action_set=0 so subsequent query reads inherited SIG_IGN",
  () => {
    const module = new WebAssembly.Module(
      readFileSync(join(fixtures!, "s1b-signal-dispatch.wasm")),
    );
    const bound: { memory?: WebAssembly.Memory; dispatch?: unknown } = {};
    const procBase = commandProcessImports(
      () => bound.memory!,
      "/",
      () => bound.dispatch,
    );
    expect(procBase.signal(SIGTERM, MODE_IGNORE)).toBe(0);
    let failedHandleOnce = false;
    let queriesAfterFail = 0;
    const runtimeProc: Record<string, (...args: number[]) => number> = {
      ...procBase,
      signal(sig: number, mode: number): number {
        if (sig === SIGTERM && mode === MODE_HANDLE && !failedHandleOnce) {
          failedHandleOnce = true;
          return -EIO;
        }
        if (sig === SIGTERM && mode === MODE_QUERY && failedHandleOnce) {
          queriesAfterFail++;
        }
        return procBase.signal(sig, mode);
      },
    };
    const runtimeNet: Record<string, (...args: number[]) => number> = {};
    stubMissingImports(module, {
      runtime_proc: runtimeProc,
      runtime_net: runtimeNet,
    });
    const wasi = new Wasi({
      args: ["s1b-signal-dispatch", "rollback-probe", "0", "0"],
      env: {},
      fs: new TestVfs(),
      preopens: { "/": "/" },
      stdout() {},
      stderr() {},
      sleep() {},
      namespaces: {
        runtime_proc: runtimeProc,
        runtime_net: runtimeNet,
      },
    });
    wasi.extendFilesystem(stockRuntimeFs);
    const instance = new WebAssembly.Instance(module, wasi.imports(module));
    bound.memory = instance.exports.memory as WebAssembly.Memory;
    bound.dispatch = instance.exports.__waffle_signal_dispatch;
    expect(wasi.start(instance)).toBe(0);
    expect(failedHandleOnce).toBe(true);
    expect(queriesAfterFail).toBe(1);
    expect(procBase.signal(SIGTERM, MODE_QUERY)).toBe(MODE_IGNORE);
  },
);

test.skipIf(!fixtures)(
  "accept4 and recvfrom commit caller sockaddr/addrlen outputs before deferred signal handlers run",
  () => {
    const module = new WebAssembly.Module(
      readFileSync(join(fixtures!, "s1b-signal-dispatch.wasm")),
    );
    const bound: { memory?: WebAssembly.Memory; dispatch?: unknown } = {};
    const procBase = commandProcessImports(
      () => bound.memory!,
      "/",
      () => bound.dispatch,
    );
    let connClosed = false;
    const runtimeProc: Record<string, (...args: number[]) => number> = { ...procBase };
    const runtimeNet: Record<string, (...args: number[]) => number> = {
      accept4(
        fd: number,
        addrPtr: number,
        addrLenPtr: number,
        _flags: number,
        outFdPtr: number,
      ): number {
        if (fd !== LISTEN_FD) return EBADF;
        writeWireInet4(bound.memory!.buffer, addrPtr, addrLenPtr);
        new DataView(bound.memory!.buffer, outFdPtr >>> 0, 4).setUint32(0, ACCEPTED_FD, true);
        // Queue SIGUSR1 while inside defer_enter; must run only AFTER decode_sockaddr completes.
        procBase.signal(SIGUSR1, MODE_RAISE);
        return 0;
      },
      recv(fd: number, bufPtr: number, len: number, _flags: number, outLenPtr: number): number {
        if (fd !== ACCEPTED_FD || connClosed) return EBADF;
        const payload = new TextEncoder().encode("DATA");
        const count = Math.min(len >>> 0, payload.length);
        new Uint8Array(bound.memory!.buffer, bufPtr >>> 0, count).set(payload.subarray(0, count));
        new DataView(bound.memory!.buffer, outLenPtr >>> 0, 4).setUint32(0, count, true);
        // Queue SIGUSR1 while inside defer_enter; handler closes ACCEPTED_FD, so getpeername
        // MUST have completed before the handler runs.
        procBase.signal(SIGUSR1, MODE_RAISE);
        return 0;
      },
      getpeername(fd: number, addrPtr: number, addrLenPtr: number): number {
        if (fd !== ACCEPTED_FD || connClosed) return EBADF;
        writeWireInet4(bound.memory!.buffer, addrPtr, addrLenPtr);
        return 0;
      },
    };
    stubMissingImports(module, {
      runtime_proc: runtimeProc,
      runtime_net: runtimeNet,
    });
    const wasi = new Wasi({
      args: ["s1b-signal-dispatch", "sockaddr-defer-probe", String(LISTEN_FD), "0"],
      env: {},
      fs: new TestVfs(),
      preopens: { "/": "/" },
      stdout() {},
      stderr() {},
      sleep() {},
      namespaces: {
        runtime_proc: runtimeProc,
        runtime_net: runtimeNet,
      },
    });
    wasi.extendFilesystem(stockRuntimeFs);
    const imports = wasi.imports(module);
    const preview1Base = imports.wasi_snapshot_preview1 as Record<
      string,
      (...args: number[]) => number
    >;
    const preview1 = {
      ...preview1Base,
      fd_close(fd: number): number {
        if (fd === ACCEPTED_FD) {
          connClosed = true;
          return 0;
        }
        return preview1Base.fd_close!(fd);
      },
    };
    const instance = new WebAssembly.Instance(module, {
      ...imports,
      wasi_snapshot_preview1: preview1,
    });
    bound.memory = instance.exports.memory as WebAssembly.Memory;
    bound.dispatch = instance.exports.__waffle_signal_dispatch;
    expect(wasi.start(instance)).toBe(0);
    expect(connClosed).toBe(true);
  },
);
