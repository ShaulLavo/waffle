import { afterEach, describe, expect, test } from "bun:test";
import { Wasi, WasiExit, type Stream } from "../core/index.js";
import { EPIPE } from "../core/control/errno.js";
import { DispatchFlags, RuntimeSignalMode } from "../core/control/signal-restart.js";
import { RIGHT_FD_WRITE } from "../core/rights.js";
import { NET_MSG_DONTWAIT, NET_MSG_NOSIGNAL } from "../browser/net/socket-lane-layout.js";
import { createRaiseSigpipe } from "../browser/worker/process-bindings.js";
import {
  KernelSocketStream,
  type KernelSocketClient,
  type KernelSocketStreamHost,
} from "../browser/worker/socket-client.js";
import { createWorkerSignalView, WorkerForkController } from "../browser/worker/fork-controller.js";
import { createStandaloneProcImports } from "../browser/worker/standalone-proc-imports.js";
import { rewriteInterrupts } from "../interrupt/rewriter.js";
import { ProcessABI } from "../proc/abi.js";
import { SignalDispatcher } from "../proc/abi/signal-dispatcher.js";
import { readOutcome } from "../proc/outcome.js";
import { PipeController } from "../proc/pipes.js";
import { WorkerPipeHost } from "../proc/worker-pipes.js";
import {
  createWorkerProcessTransport,
  ownerAttachmentPort,
  WorkerProcessClient,
  workerProcessPipeRegistry,
} from "../proc/worker-client.js";
import { createSharedControlAllocator } from "../memory/control.js";
import { DescriptorTable } from "../core/descriptors.js";
import {
  blockedPendingSignals,
  changeSignalMask,
  createLocalSignalTransport,
  setSignalDisposition,
  SignalDisposition,
  SignalMaskHow,
  SignalClaim,
} from "../proc/signals.js";
import { Signal } from "../proc/types.js";
import { createRuntime } from "../runtime.ts";
import { TestVfs } from "./vfs-test-fs.js";
import { publishHostSpawn } from "../proc/owner/host-spawn.js";

const SIGPIPE_BIT = 1n << BigInt(Signal.SIGPIPE - 1);
const encoder = new TextEncoder();
const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function createBrokenStream(kind: "pipe" | "socket", writeResult = -EPIPE): Stream {
  return {
    kind,
    read: () => 0,
    tryRead: () => 0,
    write: () => writeResult,
    tryWrite: () => writeResult,
    readiness: () => ({ readable: false, writable: false, hangup: true }),
    close: () => {},
  };
}

function createWasiHarness(options: {
  readonly raiseSigpipe?: () => void;
  readonly signalDispatcher?: SignalDispatcher;
  readonly guardImport?: () => void;
  readonly namespaces?: WebAssembly.Imports;
}) {
  const fs = new TestVfs();
  const memory = new WebAssembly.Memory({ initial: 1 });
  const wasi = new Wasi({
    args: ["test"],
    env: {},
    fs,
    preopens: {},
    stdout() {},
    stderr() {},
    sleep() {},
    ...(options.raiseSigpipe ? { raiseSigpipe: options.raiseSigpipe } : {}),
    ...(options.signalDispatcher ? { signalDispatcher: options.signalDispatcher } : {}),
    ...(options.guardImport ? { guardImport: options.guardImport } : {}),
    ...(options.namespaces ? { namespaces: options.namespaces } : {}),
  });
  wasi.bindMemory(memory);
  cleanups.push(() => wasi.descriptors.dispose());
  return { fs, memory, wasi };
}

function writeIov(memory: WebAssembly.Memory, payload: Uint8Array, iovPtr = 64, bufPtr = 128) {
  const bytes = new Uint8Array(memory.buffer);
  bytes.set(payload, bufPtr);
  const view = new DataView(memory.buffer);
  view.setUint32(iovPtr, bufPtr, true);
  view.setUint32(iovPtr + 4, payload.length, true);
  return { iovPtr, outPtr: 96 };
}

// Tiny LEB128 + Wasm section encoder for raw fd_write + fork_begin/restore tests.
function uleb(value: number): number[] {
  const out: number[] = [];
  let v = value >>> 0;
  do {
    let byte = v & 0x7f;
    v >>>= 7;
    if (v !== 0) byte |= 0x80;
    out.push(byte);
  } while (v !== 0);
  return out;
}

function sleb(value: number): number[] {
  const out: number[] = [];
  let v = value | 0;
  let more = true;
  while (more) {
    let byte = v & 0x7f;
    v >>= 7;
    const signBit = (byte & 0x40) !== 0;
    if ((v === 0 && !signBit) || (v === -1 && signBit)) more = false;
    else byte |= 0x80;
    out.push(byte);
  }
  return out;
}

function str(text: string): number[] {
  const encoded = Array.from(encoder.encode(text));
  return uleb(encoded.length).concat(encoded);
}

function sec(id: number, body: number[]): number[] {
  return [id].concat(uleb(body.length), body);
}

function vec(items: readonly (readonly number[])[]): number[] {
  const out: number[] = uleb(items.length);
  for (let i = 0; i < items.length; i++) out.push(...items[i]!);
  return out;
}

/**
 * Build a minimal standalone WASI command writing `payloadLen` bytes to fd 1 and returning 0.
 * Used to prove standalone preview1 `SIGPIPE` (no `runtimeProcess`) exits signaled(13, 141)
 * on non-empty broken stdout pipe and exits 0 on zero-byte write.
 */
function buildStandaloneStdoutWriterWasm(payloadLen: number): Uint8Array {
  // Type 0: (i32, i32, i32, i32) -> i32  (fd_write)
  // Type 1: () -> ()                     (_start)
  const types = sec(
    1,
    vec([
      [0x60, 4, 0x7f, 0x7f, 0x7f, 0x7f, 1, 0x7f],
      [0x60, 0, 0],
    ]),
  );
  const imports = sec(2, vec([str("wasi_snapshot_preview1").concat(str("fd_write"), [0x00, 0])]));
  const funcs = sec(3, vec([[1]]));
  const memory = sec(5, vec([[0x00, 1]]));
  const exportsSec = sec(
    7,
    vec([str("memory").concat([0x02, 0]), str("_start").concat([0x00, 1])]),
  );
  // iov at 0 = { ptr: 16, len: payloadLen }, nwritten at 8
  const body = [
    0x00, // 0 locals
    0x41,
    ...sleb(0),
    0x41,
    ...sleb(16),
    0x36,
    0x02,
    0x00, // i32.store 0 <- 16
    0x41,
    ...sleb(4),
    0x41,
    ...sleb(payloadLen),
    0x36,
    0x02,
    0x00, // i32.store 4 <- payloadLen
    0x41,
    ...sleb(1), // fd = 1
    0x41,
    ...sleb(0), // iovs = 0
    0x41,
    ...sleb(1), // count = 1
    0x41,
    ...sleb(8), // nwritten = 8
    0x10,
    0x00, // call fd_write
    0x1a, // drop
    0x0b, // end
  ];
  const code = sec(10, vec([uleb(body.length).concat(body)]));
  return new Uint8Array(
    [0, 97, 115, 109, 1, 0, 0, 0].concat(types, imports, funcs, memory, exportsSec, code),
  );
}

/**
 * Build a Phase 1 fork Wasm module exporting `__waffle_signal_dispatch() -> i32` AND calling
 * direct raw `wasi_snapshot_preview1.fd_write(fd, ...)` on a broken pipe inside the fork child:
 * - `raw_land(fd) -> i32`: forks, calls raw `fd_write`, verifies `EPIPE` + `CHECK_FATAL > 0`,
 *   calls `fork_restore()` and returns the restored child pid.
 * - `raw_import_after(fd) -> i32`: forks, calls raw `fd_write`, ignores `EPIPE` and calls raw
 *   `fd_write` a second time (must throw via `assertNotLanding`).
 * - `raw_loop_after(fd) -> i32`: forks, calls raw `fd_write`, ignores `EPIPE` and spins in Wasm
 *   (must throw via bounded `__waffle_fatal` grace under `interval: 1`).
 * - `__waffle_signal_dispatch() -> i32`: increments linear memory counter at addr 256 and returns RAN.
 */
function buildRawForkSigpipeWasm(): Uint8Array {
  // Type 0: (i32, i32, i32, i32) -> i32 (fd_write)
  // Type 1: () -> i32                   (fork_begin, fork_restore, __waffle_signal_dispatch)
  // Type 2: (i32, i32) -> i32           (runtime_proc.signal)
  // Type 3: (i32) -> i32                (raw_land, raw_import_after, raw_loop_after)
  const types = sec(
    1,
    vec([
      [0x60, 4, 0x7f, 0x7f, 0x7f, 0x7f, 1, 0x7f],
      [0x60, 0, 1, 0x7f],
      [0x60, 2, 0x7f, 0x7f, 1, 0x7f],
      [0x60, 1, 0x7f, 1, 0x7f],
    ]),
  );
  // Imports:
  // 0: wasi_snapshot_preview1.fd_write (type 0)
  // 1: runtime_proc.fork_begin         (type 1)
  // 2: runtime_proc.fork_restore       (type 1)
  // 3: runtime_proc.signal             (type 2)
  const imports = sec(
    2,
    vec([
      str("wasi_snapshot_preview1").concat(str("fd_write"), [0x00, 0]),
      str("runtime_proc").concat(str("fork_begin"), [0x00, 1]),
      str("runtime_proc").concat(str("fork_restore"), [0x00, 1]),
      str("runtime_proc").concat(str("signal"), [0x00, 2]),
    ]),
  );
  // Defined functions:
  // 4: __waffle_signal_dispatch (type 1)
  // 5: raw_land                 (type 3)
  // 6: raw_import_after         (type 3)
  // 7: raw_loop_after           (type 3)
  const funcs = sec(3, vec([[1], [3], [3], [3]]));
  const memory = sec(5, vec([[0x00, 1]]));
  const exportsSec = sec(
    7,
    vec([
      str("memory").concat([0x02, 0]),
      str("__waffle_signal_dispatch").concat([0x00, 4]),
      str("raw_land").concat([0x00, 5]),
      str("raw_import_after").concat([0x00, 6]),
      str("raw_loop_after").concat([0x00, 7]),
    ]),
  );
  // fn 4: __waffle_signal_dispatch -> mem[256] += 1; return 1
  const dispatchBody = [
    0x00,
    0x41,
    ...sleb(256),
    0x41,
    ...sleb(256),
    0x28,
    0x02,
    0x00,
    0x41,
    0x01,
    0x6a,
    0x36,
    0x02,
    0x00,
    0x41,
    ...sleb(DispatchFlags.RAN),
    0x0b,
  ];
  const setupIovAndFork = [
    // iov at 0 = { ptr: 16, len: 1 }
    0x41,
    ...sleb(0),
    0x41,
    ...sleb(16),
    0x36,
    0x02,
    0x00,
    0x41,
    ...sleb(4),
    0x41,
    ...sleb(1),
    0x36,
    0x02,
    0x00,
    0x10,
    0x01, // call fork_begin
    0x1a, // drop
    // raw fd_write(fd, 0, 1, 8)
    0x20,
    0x00,
    0x41,
    0x00,
    0x41,
    0x01,
    0x41,
    0x08,
    0x10,
    0x00,
  ];
  // fn 5: raw_land(fd) -> store errno in local 1, call signal(0, CHECK_FATAL) in local 2,
  // if errno == 64 && check > 0 call fork_restore() else return -1
  const rawLandBody = [
    0x01,
    0x02,
    0x7f, // 2 i32 locals (local 1 = errno, local 2 = check)
    ...setupIovAndFork,
    0x21,
    0x01, // local.set 1
    0x41,
    0x00,
    0x41,
    ...sleb(RuntimeSignalMode.CHECK_FATAL),
    0x10,
    0x03, // call signal(0, CHECK_FATAL)
    0x21,
    0x02, // local.set 2
    0x20,
    0x01,
    0x41,
    ...sleb(EPIPE),
    0x46, // errno == EPIPE
    0x20,
    0x02,
    0x41,
    0x00,
    0x4a, // check > 0
    0x71, // i32.and
    0x04,
    0x7f, // if (result i32)
    0x10,
    0x02, // call fork_restore
    0x05, // else
    0x41,
    ...sleb(-1),
    0x0b, // end if
    0x0b, // end fn
  ];
  // fn 6: raw_import_after(fd) -> fork, raw fd_write, ignore EPIPE, raw fd_write again
  const rawImportAfterBody = [
    0x00,
    ...setupIovAndFork,
    0x1a, // drop first errno
    0x20,
    0x00,
    0x41,
    0x00,
    0x41,
    0x01,
    0x41,
    0x08,
    0x10,
    0x00, // second raw fd_write -> must trap
    0x0b,
  ];
  // fn 7: raw_loop_after(fd) -> fork, raw fd_write, ignore EPIPE, spin in loop (hits interval-1 fatal cap)
  const rawLoopAfterBody = [
    0x00,
    ...setupIovAndFork,
    0x1a, // drop errno
    0x03,
    0x40, // loop
    0x0c,
    0x00, // br 0
    0x0b, // end loop
    0x41,
    0x00,
    0x0b,
  ];
  const code = sec(
    10,
    vec([
      uleb(dispatchBody.length).concat(dispatchBody),
      uleb(rawLandBody.length).concat(rawLandBody),
      uleb(rawImportAfterBody.length).concat(rawImportAfterBody),
      uleb(rawLoopAfterBody.length).concat(rawLoopAfterBody),
    ]),
  );
  return new Uint8Array(
    [0, 97, 115, 109, 1, 0, 0, 0].concat(types, imports, funcs, memory, exportsSec, code),
  );
}

describe("S2b: unified SIGPIPE across Wasi.fd_write, sock_send, ProcessABI.write, and KernelSocketStream", () => {
  test("createRaiseSigpipe enforces thread-member discard, diagnostic suppression, standalone default, fatal, fork child, ignored, blocked, and handled semantics", () => {
    const transport = createLocalSignalTransport();
    const signalView = createWorkerSignalView(transport)!;
    let defaultCalls = 0;
    let fatalCalls = 0;
    let dispatched = 0;
    let diagnostic = false;

    const dispatcher = new SignalDispatcher({
      signalView: () => signalView,
      checkFatal: () => {
        if (readOutcome(signalView.physicalOutcome)?.kind === "signaled") fatalCalls++;
      },
    });
    dispatcher.bind(() => {
      dispatched++;
      // Clear SIGPIPE pending bit as libc's claim_signal would.
      setSignalDisposition(transport.signalState, Signal.SIGPIPE, SignalDisposition.IGNORE);
      setSignalDisposition(transport.signalState, Signal.SIGPIPE, SignalDisposition.HANDLE);
      return DispatchFlags.RAN;
    });

    // 1. Non-main thread member discards SIGPIPE completely.
    const threadRaise = createRaiseSigpipe({
      isThreadMember: true,
      signalView,
      defaultSignal: () => {
        defaultCalls++;
      },
      checkFatal: () => {
        fatalCalls++;
      },
      signalDispatcher: dispatcher,
    });
    threadRaise();
    expect(readOutcome(transport.outcome)).toBeNull();
    expect(blockedPendingSignals(transport.signalState)).toBe(0n);
    expect(defaultCalls).toBe(0);
    expect(fatalCalls).toBe(0);

    // 2. Host diagnostic write suppresses SIGPIPE completely.
    diagnostic = true;
    const mainRaise = createRaiseSigpipe({
      isThreadMember: false,
      isDiagnosticWrite: () => diagnostic,
      signalView,
      defaultSignal: () => {
        defaultCalls++;
      },
      checkFatal: () => {
        fatalCalls++;
      },
      signalDispatcher: dispatcher,
    });
    mainRaise();
    expect(readOutcome(transport.outcome)).toBeNull();
    expect(fatalCalls).toBe(0);
    diagnostic = false;

    // 3. Standalone mode (!signalView) invokes defaultSignal(SIGPIPE).
    const standaloneSignals: number[] = [];
    const standaloneRaise = createRaiseSigpipe({
      isThreadMember: false,
      signalView: undefined,
      defaultSignal: (sig) => standaloneSignals.push(sig),
      checkFatal: () => {
        fatalCalls++;
      },
    });
    standaloneRaise();
    expect(standaloneSignals).toEqual([Signal.SIGPIPE]);

    // 4. SIG_IGN ignores SIGPIPE without fatal or dispatch.
    setSignalDisposition(transport.signalState, Signal.SIGPIPE, SignalDisposition.IGNORE);
    mainRaise();
    expect(readOutcome(transport.outcome)).toBeNull();
    expect(blockedPendingSignals(transport.signalState)).toBe(0n);
    expect(dispatched).toBe(0);

    // 5. Blocked SIGPIPE stays pending without fatal or dispatch.
    setSignalDisposition(transport.signalState, Signal.SIGPIPE, SignalDisposition.HANDLE);
    changeSignalMask(transport.signalState, SignalMaskHow.SETMASK, SIGPIPE_BIT);
    mainRaise();
    expect(blockedPendingSignals(transport.signalState) & SIGPIPE_BIT).toBe(SIGPIPE_BIT);
    expect(dispatched).toBe(0);

    // 6. Unblocked handled SIGPIPE dispatches synchronously.
    changeSignalMask(transport.signalState, SignalMaskHow.SETMASK, 0n);
    mainRaise();
    expect(dispatched).toBe(1);
    expect(readOutcome(transport.outcome)).toBeNull();

    // 7. Phase 1 fork child default SIGPIPE invokes onTerminalSignal without claiming physical fatal or dispatching.
    const childTransport = createLocalSignalTransport();
    const childView = createWorkerSignalView(childTransport)!;
    const landed: number[] = [];
    childView.onTerminalSignal = (sig) => landed.push(sig);
    const childRaise = createRaiseSigpipe({
      isThreadMember: false,
      signalView: childView,
      defaultSignal: () => {
        defaultCalls++;
      },
      checkFatal: () => {
        fatalCalls++;
      },
      signalDispatcher: dispatcher,
    });
    childRaise();
    expect(landed).toEqual([Signal.SIGPIPE]);
    expect(fatalCalls).toBe(0);
    expect(dispatched).toBe(1);

    // 8. Normal default SIGPIPE claims fatal SIGPIPE (13 / status 141) and invokes checkFatal().
    setSignalDisposition(transport.signalState, Signal.SIGPIPE, SignalDisposition.DEFAULT);
    mainRaise();
    expect(readOutcome(transport.outcome)).toEqual({
      kind: "signaled",
      code: Signal.SIGPIPE,
      status: 141,
    });
    expect(fatalCalls).toBe(1);
  });

  test("Wasi.fd_write, Wasi.sock_send, ProcessABI.write, and KernelSocketStream enforce exact single-raise boundaries", () => {
    let raises = 0;
    const { fs, memory, wasi } = createWasiHarness({
      raiseSigpipe: () => {
        raises++;
      },
    });
    const brokenPipeFd = wasi.descriptors.open(createBrokenStream("pipe"), RIGHT_FD_WRITE, 0n);
    const partialPipeFd = wasi.descriptors.open(createBrokenStream("pipe", 3), RIGHT_FD_WRITE, 0n);
    const brokenSockFd = wasi.descriptors.open(createBrokenStream("socket"), RIGHT_FD_WRITE, 0n);

    // Non-empty pipe EPIPE raises once.
    const nonEmpty = writeIov(memory, encoder.encode("abc"));
    expect(wasi.fdWrite(brokenPipeFd, nonEmpty.iovPtr, 1, nonEmpty.outPtr)).toBe(EPIPE);
    expect(raises).toBe(1);

    // Zero-length pipe write does not raise SIGPIPE.
    const empty = writeIov(memory, new Uint8Array(0), 80, 160);
    expect(wasi.fdWrite(brokenPipeFd, empty.iovPtr, 1, empty.outPtr)).toBe(EPIPE);
    expect(raises).toBe(1);

    // Partial pipe write (> 0 bytes) does not raise SIGPIPE.
    expect(wasi.fdWrite(partialPipeFd, nonEmpty.iovPtr, 1, nonEmpty.outPtr)).toBe(0);
    expect(raises).toBe(1);

    // Broken socket via fd_write and sock_send raises once each.
    expect(wasi.fdWrite(brokenSockFd, nonEmpty.iovPtr, 1, nonEmpty.outPtr)).toBe(EPIPE);
    expect(raises).toBe(2);
    const sockSendModule = new WebAssembly.Module(
      new Uint8Array(
        [0, 97, 115, 109, 1, 0, 0, 0].concat(
          sec(1, vec([[0x60, 5, 0x7f, 0x7f, 0x7f, 0x7f, 0x7f, 1, 0x7f]])),
          sec(2, vec([str("wasi_snapshot_preview1").concat(str("sock_send"), [0x00, 0])])),
        ),
      ),
    );
    const sockSend = (
      wasi.imports(sockSendModule).wasi_snapshot_preview1 as Record<
        string,
        (fd: number, data: number, len: number, flags: number, out: number) => number
      >
    ).sock_send!;
    expect(sockSend(brokenSockFd, nonEmpty.iovPtr, 1, 0, nonEmpty.outPtr)).toBe(EPIPE);
    expect(raises).toBe(3);

    // KernelSocketStream.write / tryWrite pass NET_MSG_NOSIGNAL internally so descriptor writes
    // never double-raise SIGPIPE on top of Wasi.fd_write / ProcessABI.write.
    const sentFlags: number[] = [];
    const fakeClient = {
      pollNotify: new Int32Array(new SharedArrayBuffer(4)),
      send(_grant: unknown, _data: Uint8Array, flags: number) {
        sentFlags.push(flags);
        return { errno: EPIPE, count: 0 };
      },
    } as unknown as KernelSocketClient;
    const fakeHost = {
      getFileFlags: () => 0,
      descriptorControl: {
        inspectHandle: () => ({ kernelFd: 7, snapshot: { descId: 1, slotIncarnation: 1n } }),
        slotGeneration: () => undefined,
        readSlot: () => ({ descId: 1, slotIncarnation: 1n }),
      },
      adoptKernelFd: () => 1 as never,
      release: () => {},
    } as unknown as KernelSocketStreamHost;
    const stream = new KernelSocketStream(fakeClient, fakeHost, 1 as never);
    const kernelSockFd = wasi.descriptors.open(stream, RIGHT_FD_WRITE, 0n);
    expect(wasi.fdWrite(kernelSockFd, nonEmpty.iovPtr, 1, nonEmpty.outPtr)).toBe(EPIPE);
    expect(raises).toBe(4);
    expect(sentFlags).toEqual([NET_MSG_NOSIGNAL]);
    expect(stream.tryWrite([encoder.encode("z")])).toBe(-EPIPE);
    expect(sentFlags).toEqual([NET_MSG_NOSIGNAL, NET_MSG_DONTWAIT | NET_MSG_NOSIGNAL]);

    // ProcessABI.write raises SIGPIPE once on broken pipe and broken socket, never on zero-length or partial.
    const signals = createLocalSignalTransport();
    const abi = new ProcessABI({
      memory,
      descriptors: wasi.descriptors,
      fs,
      pid: 10,
      processIdentity: { pid: 10, parentPid: 1 },
      service: { pid: 10, job: 1, cwd: () => "/", defaultSignal: () => {} } as never,
      signals,
      raiseSigpipe: () => {
        raises++;
      },
    });
    expect(abi.imports.write!(brokenPipeFd, 128, 3)).toBe(-EPIPE);
    expect(raises).toBe(5);
    expect(abi.imports.write!(brokenPipeFd, 128, 0)).toBe(0);
    expect(raises).toBe(5);
    expect(abi.imports.write!(partialPipeFd, 128, 3)).toBe(3);
    expect(raises).toBe(5);
    expect(abi.imports.write!(kernelSockFd, 128, 3)).toBe(-EPIPE);
    expect(raises).toBe(6);
    expect(sentFlags[2]).toBe(NET_MSG_DONTWAIT | NET_MSG_NOSIGNAL);

    // Regular file write never raises SIGPIPE.
    fs.writeFile("/out.txt", "");
    const rootHandle = fs.preopen("/");
    const resolved = fs.resolve(rootHandle, "out.txt", true);
    if (typeof resolved === "number" || resolved.node === undefined)
      throw new Error("missing out.txt");
    fs.retain(resolved.node);
    const fileFd = wasi.descriptors.open(
      { kind: "file", handle: resolved.node, append: false },
      RIGHT_FD_WRITE,
      0n,
    );
    expect(wasi.fdWrite(fileFd, nonEmpty.iovPtr, 1, nonEmpty.outPtr)).toBe(0);
    expect(abi.imports.write!(fileFd, 128, 3)).toBe(3);
    expect(raises).toBe(6);
  });

  test("Phase 1 fork child direct raw fd_write at rewrite interval 1 with __waffle_signal_dispatch exported", () => {
    const rewritten = rewriteInterrupts(buildRawForkSigpipeWasm(), { interval: 1 });
    const module = new WebAssembly.Module(rewritten);
    const parentSignals = createLocalSignalTransport();
    const signalView = createWorkerSignalView(parentSignals)!;
    const memRef: { current?: WebAssembly.Memory } = {};
    const fs = new TestVfs();

    let nextPid = 300;
    const committedExits: Array<{
      readonly pid: number;
      readonly kind: string;
      readonly code: number;
    }> = [];
    const mockClient = {
      pid: 10,
      processIdentity: { pid: 10, parentPid: 1 },
      hasLiveSibling: () => false,
      forkReserve: () => nextPid++,
      forkCancel: () => {},
      forkExit: (pid: number, kind: string, code: number) => {
        committedExits.push({ pid, kind, code });
        return pid;
      },
      forkExec: (pid: number) => pid,
    } as unknown as WorkerProcessClient;

    const refs: { wasi?: Wasi; abi?: ProcessABI } = {};
    const controller = new WorkerForkController({
      module,
      hasProcessOwner: true,
      hasMemoryGroup: false,
      hasLinkPlan: false,
      hasGraphics: false,
      hasCustomInstantiate: false,
      hasExecutorNamespaces: false,
      isThreadMember: () => false,
      hasSpawnedThread: () => false,
      memory: () => memRef.current,
      wasi: () => refs.wasi,
      rebindMemory: (m) => refs.wasi!.bindMemory(m),
      process: () => refs.abi,
      runtimeProcess: () => mockClient,
      forkExec: (pid) => pid,
      signalView: () => signalView,
      checkActive: () => {},
      setSnapshotBytes: () => {},
    });

    const dispatcher = new SignalDispatcher({
      signalView: () => signalView,
      hasPendingLanding: () => controller.hasPendingLanding,
      checkFatal: () => {
        const winner = readOutcome(signalView.physicalOutcome);
        if (winner) throw new WasiExit(winner.status ?? 1);
      },
    });
    const raiseSigpipe = createRaiseSigpipe({
      isThreadMember: false,
      signalView,
      defaultSignal: () => {
        throw new Error("unexpected standalone defaultSignal");
      },
      checkFatal: () => {
        const winner = readOutcome(signalView.physicalOutcome);
        if (winner) throw new WasiExit(winner.status ?? 1);
      },
      signalDispatcher: dispatcher,
    });
    const standalone = createStandaloneProcImports({
      forkController: controller,
      wasi: () => refs.wasi,
      inherited: () => [],
      dispatcher,
      fatal: () => 0,
      defaultSignal: () => {},
      checkActive: () => {},
      checkFatal: () => {},
      parkIfStopped: () => {},
    });
    const wasi = new Wasi({
      fs,
      args: ["raw-fork-sigpipe"],
      env: {},
      preopens: {},
      stdout: () => {},
      stderr: () => {},
      sleep: () => {},
      guardImport: () => controller.assertNotLanding(),
      signalDispatcher: dispatcher,
      raiseSigpipe,
      namespaces: { runtime_proc: standalone.imports },
    });
    refs.wasi = wasi;
    cleanups.push(() => wasi.descriptors.dispose());
    const abi = new ProcessABI({
      memory: () => memRef.current!,
      descriptors: wasi.descriptors,
      fs,
      pid: 10,
      processIdentity: { pid: 10, parentPid: 1 },
      service: { pid: 10, job: 1, cwd: () => "/", defaultSignal: () => {} } as never,
      signals: parentSignals,
      signalView,
      signalDispatcher: dispatcher,
      raiseSigpipe,
    });
    refs.abi = abi;
    standalone.attachSignalBackend(abi.signalBackend);

    const instance = new WebAssembly.Instance(module, wasi.imports(module));
    memRef.current = instance.exports.memory as WebAssembly.Memory;
    wasi.bindMemory(memRef.current);
    dispatcher.bind(instance.exports.__waffle_signal_dispatch);
    expect(dispatcher.hasDispatcher).toBe(true);

    const pipe = new PipeController();
    const reader = pipe.retain(1, "read");
    const writer = pipe.retain(1, "write");
    reader.close();
    const brokenFd = wasi.descriptors.open(writer, RIGHT_FD_WRITE, 0n);

    // 1. Direct raw fd_write on broken pipe latches SIGPIPE landing, bypasses __waffle_signal_dispatch,
    // returns EPIPE + CHECK_FATAL > 0, and fork_restore returns the child PID cleanly.
    const rawLand = instance.exports.raw_land as (fd: number) => number;
    expect(rawLand(brokenFd)).toBe(300);
    expect(controller.inChildMode).toBe(false);
    expect(controller.hasPendingLanding).toBe(false);
    expect(new DataView(memRef.current.buffer).getInt32(256, true)).toBe(0);
    expect(committedExits).toEqual([{ pid: 300, kind: "signaled", code: Signal.SIGPIPE }]);
    expect(readOutcome(parentSignals.outcome)).toBeNull();

    // 2. Ignoring EPIPE after raw fd_write and invoking another ordinary import throws pending fork landing.
    const rawImportAfter = instance.exports.raw_import_after as (fd: number) => number;
    expect(() => rawImportAfter(brokenFd)).toThrow(/pending fork landing/);
    expect(controller.hasPendingLanding).toBe(true);
    expect(controller.forkRestore()).toBe(301);

    // 3. Ignoring EPIPE after raw fd_write and looping in Wasm under interval 1 hits the bounded fatal cap.
    const rawLoopAfter = instance.exports.raw_loop_after as (fd: number) => number;
    expect(() => rawLoopAfter(brokenFd)).toThrow(/pending fork landing/);
    expect(controller.hasPendingLanding).toBe(true);
    expect(controller.forkRestore()).toBe(302);
  });

  test("pure WASI command on real runtime Worker exits signaled(13, 141) on broken stdout pipe and 0 on empty write", async () => {
    const runtime = createRuntime({
      filesystem: { storage: "memory" },
      workers: {
        fs: new URL("../browser/fs-worker.ts", import.meta.url),
        processOwner: new URL("../browser/process-owner-worker.ts", import.meta.url),
        preview1: new URL("../browser/preview1-worker.ts", import.meta.url),
        notification: new URL("../browser/notification-worker.ts", import.meta.url),
      },
    });
    cleanups.push(() => runtime.dispose());

    const nonEmptyWasm = buildStandaloneStdoutWriterWasm(4);
    const emptyWasm = buildStandaloneStdoutWriterWasm(0);
    await runtime.filesystem.writeFile("/bin/write-nonempty", nonEmptyWasm, { mode: 0o755 });
    await runtime.filesystem.writeFile("/bin/write-empty", emptyWasm, { mode: 0o755 });

    const service = await runtime.processes();
    const supervisor = await service.ready();
    const root = createWorkerProcessTransport({
      pid: runtime.identities.pid(),
      job: runtime.identities.job(),
      identity: runtime.identities.buffer,
    });
    const rootFs = runtime.filesystem.createIdentity();
    root.data = { filesystem: rootFs };
    await service.adoptRuntimeRoot(root, { memory: [], output: () => {} });
    const descriptors = new DescriptorTable();
    cleanups.push(() => descriptors.dispose());
    const pipes = new WorkerPipeHost({
      allocateShared: createSharedControlAllocator(service.rootControlGrant(root.pid), (buffer) =>
        service.rootControlAllocated(root.pid, buffer),
      ),
      transport: root,
      registry: workerProcessPipeRegistry(root),
      notice: (handle) => ownerAttachmentPort(service.processOwner(root.pid)).postPipe(handle),
    });
    const notices: Parameters<typeof service.runtimeMessage>[0][] = [];
    const client = new WorkerProcessClient({
      signalClaim: SignalClaim.MAIN,
      transport: root,
      descriptors,
      codec: pipes.codec(),
      postMessage: (message) => notices.push(message),
      createPipe: () => pipes.createPipe(),
      processOwner: service.processOwner(root.pid),
    });
    const flush = async () => {
      while (notices.length > 0) await service.runtimeMessage(notices.shift()!, root.pid);
    };

    const runWithBrokenStdout = async (executable: string) => {
      const [reader, writer] = pipes.createPipe();
      reader.close();
      const brokenFd = descriptors.open(writer, RIGHT_FD_WRITE, 0n);
      try {
        const child = await publishHostSpawn(client, root.pid, {
          executable,
          argv: [executable],
          env: {},
          cwd: "/",
          job: -1,
          fds: [{ child: 1, parent: brokenFd }],
        });
        await flush();
        await service.admitted(child);
        const exit = await supervisor.waitForExit(root.pid, child);
        client.wait(root.pid, child);
        await flush();
        return exit;
      } finally {
        descriptors.close(brokenFd);
      }
    };

    expect(await runWithBrokenStdout("/bin/write-nonempty")).toEqual({
      kind: "signaled",
      code: Signal.SIGPIPE,
      status: 141,
    });
    expect(await runWithBrokenStdout("/bin/write-empty")).toEqual({
      kind: "exited",
      code: 0,
      status: 0,
    });
  }, 60_000);
});
