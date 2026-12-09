import {
  KernelSocketClient,
  KernelSocketStream,
  type KernelSocketStreamHost,
} from "../../browser/worker/socket-client.js";
import { DispatchFlags } from "../../core/control/signal-restart.js";
import { OpenDescription } from "../../core/descriptors.js";
import { Wasi } from "../../core/wasi.js";
import { ProcessABI, type ProcessService } from "../../proc/abi.js";
import { SignalDispatcher } from "../../proc/abi/signal-dispatcher.js";
import { outcomeWord } from "../../proc/outcome.js";
import {
  setSignalDisposition,
  SignalDisposition,
  signalPending,
  takeSignal,
  type SignalTransport,
  type SignalView,
} from "../../proc/signals.js";
import { Signal } from "../../proc/types.js";
import { TestVfs } from "../vfs-test-fs.js";
import { withoutResizableBuffer } from "./memory-conversion.js";

interface StartMessage {
  readonly lane: SharedArrayBuffer;
  readonly port: MessagePort;
  readonly signalState: SharedArrayBuffer;
  readonly interrupt: SharedArrayBuffer;
}

const baseService: ProcessService = {
  cwd: () => "/",
  spawn: () => -52,
  wait: () => null,
  waitid: () => null,
  childExited: () => false,
  waitJob: () => null,
  jobEmpty: () => false,
  jobCleanupReady: () => false,
  kill: () => {},
  killJob: () => {},
  defaultSignal: () => {},
  startStatus: () => 0,
  jobOf: () => 1,
};

const socketHost: KernelSocketStreamHost = {
  descriptorControl: {
    slotGeneration: () => undefined,
    readSlot: () => ({ slotIncarnation: 1, descId: 1 }),
    inspectHandle() {
      return {
        snapshot: {
          kernelFd: 3,
          descId: 1,
          slotIncarnation: 1,
          kind: "socket" as const,
        },
      };
    },
  },
  getFileFlags: () => 0,
  adoptKernelFd: () => 1,
  release() {},
} as unknown as KernelSocketStreamHost;

self.onmessage = (event: MessageEvent<StartMessage>) => {
  const { lane, port, signalState, interrupt } = event.data;
  const transport: SignalTransport = {
    signalState: new Int32Array(signalState),
    interrupt: new Int32Array(interrupt),
    requestedSignal: new Int32Array(new SharedArrayBuffer(4)),
    outcome: outcomeWord(),
    park: new Int32Array(new SharedArrayBuffer(4)),
  };
  const view: SignalView = {
    physicalOutcome: transport.outcome,
    physicalInterrupt: transport.interrupt,
    signals: transport,
    spawnDiagnostic: "",
  };
  setSignalDisposition(transport.signalState, Signal.SIGUSR1, SignalDisposition.HANDLE);

  // Force fixed-buffer mode so every memory.grow(1) genuinely detaches the old ArrayBuffer.
  const memory = new WebAssembly.Memory({ initial: 1, maximum: 8 });
  withoutResizableBuffer(memory);

  const dispatcher = new SignalDispatcher({
    signalView: () => view,
    checkFatal: () => {},
  });
  let handlersRun = 0;
  dispatcher.bind(() => {
    dispatcher.exitCritical();
    const sig = takeSignal(transport.signalState, transport.interrupt);
    if (sig !== Signal.SIGUSR1) return DispatchFlags.NONE;
    memory.grow(1);
    handlersRun++;
    return DispatchFlags.RAN | DispatchFlags.SA_RESTART;
  });

  const client = new KernelSocketClient({
    connection: { lane, port },
    checkActive: () => {},
    interruptPending: () => signalPending(transport),
    raiseSigpipe: () => {},
    signalDispatcher: dispatcher,
  });
  const stream = new KernelSocketStream(client, socketHost, 1, {
    kernelFd: 3,
    descId: 1,
    slotIncarnation: 1,
  });
  const wasi = new Wasi({
    args: [],
    env: {},
    fs: new TestVfs(),
    preopens: { "/": "/" },
    stdout() {},
    stderr() {},
    sleep() {},
    interruptPending: () => signalPending(transport),
    signalDispatcher: dispatcher,
  });
  const fd = wasi.descriptors.add(new OpenDescription(stream), {
    rightsBase: 0xffff_ffffn,
    rightsInheriting: 0n,
  });
  wasi.start({ exports: { memory, _start() {} } });
  const fns = wasi["functions"]();

  // 1. 2-iovec WASI fd_read: attempt #1 gets NET_REPLY_RESTART -> memory.grow detaches old buffer
  //    -> attempt #2 commits "ABCD" and scatters into the NEW grown ArrayBuffer.
  const beforeRead = memory.buffer;
  const dv1 = new DataView(beforeRead);
  dv1.setUint32(64, 200, true);
  dv1.setUint32(68, 2, true);
  dv1.setUint32(72, 300, true);
  dv1.setUint32(76, 2, true);
  const readErrno = fns.fd_read(fd, 64, 2, 96);
  const readCount = new DataView(memory.buffer).getUint32(96, true);
  const readPart1 = new TextDecoder().decode(new Uint8Array(memory.buffer, 200, 2));
  const readPart2 = new TextDecoder().decode(new Uint8Array(memory.buffer, 300, 2));
  const readDetached = beforeRead.byteLength === 0 && memory.buffer !== beforeRead;

  // 2. Single-iovec WASI fd_write: attempt #1 gets NET_REPLY_RESTART -> memory.grow detaches old
  //    buffer -> attempt #2 re-resolves guest view on NEW buffer and sends "HELLO".
  const beforeWrite = memory.buffer;
  new Uint8Array(beforeWrite, 400, 5).set(new TextEncoder().encode("HELLO"));
  const dv2 = new DataView(beforeWrite);
  dv2.setUint32(112, 400, true);
  dv2.setUint32(116, 5, true);
  const writeErrno = fns.fd_write(fd, 112, 1, 128);
  const writeCount = new DataView(memory.buffer).getUint32(128, true);
  const writeDetached = beforeWrite.byteLength === 0 && memory.buffer !== beforeWrite;

  // 3. runtime_proc.read (KernelSocketStream.tryRead with MSG_DONTWAIT): attempt #1 gets
  //    NET_REPLY_RESTART -> memory.grow detaches old buffer -> attempt #2 commits "WXYZ".
  const abi = new ProcessABI({
    pid: 2,
    processIdentity: { pid: 2, parentPid: 1 },
    memory: () => memory,
    descriptors: wasi.descriptors,
    fs: new TestVfs(),
    service: baseService,
    signals: transport,
    signalView: view,
    signalDispatcher: dispatcher,
  });
  const beforeProcRead = memory.buffer;
  const procReadRc = abi.imports.read!(fd, 500, 4);
  const procReadBytes = new TextDecoder().decode(new Uint8Array(memory.buffer, 500, 4));
  const procReadDetached = beforeProcRead.byteLength === 0 && memory.buffer !== beforeProcRead;

  client.dispose();
  self.postMessage({
    readErrno,
    readCount,
    readPart1,
    readPart2,
    readDetached,
    writeErrno,
    writeCount,
    writeDetached,
    procReadRc,
    procReadBytes,
    procReadDetached,
    handlersRun,
    finalPages: memory.buffer.byteLength / 65536,
  });
};
