import type { Wasi, Stream } from "../../core/index.js";
import type { ProcessABI } from "../../proc/abi.js";
import type { VfsRuntimeClient as FilesystemClient } from "../../vfs/runtime-bridge.js";
import {
  arrayAppend,
  closePort,
  listenAbort,
  objectEntries,
  SetConstructor,
  setAdd,
  unlistenAbort,
} from "../../proc/intrinsics.ts";
import { controlWait } from "../../proc/control.js";
import { assertTerminalWaitAllowed } from "../../proc/terminal-turn.js";
import { ExecutableFormatError } from "../../proc/start-failure.js";
import { requestSignal, signalPending, type SignalTransport } from "../../proc/signals.js";
import { Signal } from "../../proc/types.js";
import type {
  WorkerProcessClientOptions,
  WorkerProcessMessage,
  WorkerProcessOwner,
  WorkerProcessTransport,
  ownerAttachmentPort,
  workerProcessPipeRegistry,
  workerProcessTtyTable,
} from "../../proc/worker-client.js";
import type { TtyEndpointTransport } from "../../proc/tty/endpoint.js";
import type { WorkerPipeHost } from "../../proc/worker-pipes.js";
import type { createFilesystemDescriptorCodec } from "../../proc/filesystem-codec.js";
import type { Preview1NetworkConnection } from "../preview1-network-types.js";
import type { SocketLaneConnection } from "../net/socket-lane-layout.js";
import type { createRuntimeTerminalCodec } from "../runtime-terminals.js";
import type { observePipePoll } from "../operations/guest.js";
import { deliveredTerminalOutput, type TerminalOutputWriter } from "../terminal-output.js";
import type { WorkerExecutor } from "../worker.js";

export interface ExecDescriptorHandoff {
  readonly keptFds: ReadonlySet<number>;
}

interface ProcessBindingOptions {
  fs: FilesystemClient;
  transport: WorkerProcessTransport;
  wasi: Wasi;
  executor: Pick<WorkerExecutor, "resolveTerminal" | "spawnData">;
  discardedStdio: Stream[];
  hostOutput: TerminalOutputWriter | undefined;
  output(type: "stdout" | "stderr", data: Uint8Array): number;
  cancellation: AbortController;
  allocateShared(length: number): SharedArrayBuffer;
  postMessage(message: WorkerProcessMessage): void;
  checkActive(): void;
  checkIoActive(): void;
  onExecCommit(handoff: ExecDescriptorHandoff): void;
  onThreadSpawn(): void;
  processOwner?: WorkerProcessOwner;
  ttyTransport?(): TtyEndpointTransport;
  importSocket?: (kernelFd: number, handle: number) => Stream;
}

interface ProcessBindingModules {
  WorkerPipeHost: typeof WorkerPipeHost;
  createFilesystemDescriptorCodec: typeof createFilesystemDescriptorCodec;
  createRuntimeTerminalCodec: typeof createRuntimeTerminalCodec;
  workerProcessPipeRegistry: typeof workerProcessPipeRegistry;
  workerProcessTtyTable: typeof workerProcessTtyTable;
  ownerAttachmentPort: typeof ownerAttachmentPort;
}

export function processBindingOptions(
  options: ProcessBindingOptions,
  modules: ProcessBindingModules,
): WorkerProcessClientOptions {
  const { fs, transport, wasi, executor, checkActive, checkIoActive, cancellation, postMessage } =
    options;
  const {
    WorkerPipeHost,
    createFilesystemDescriptorCodec,
    createRuntimeTerminalCodec,
    workerProcessPipeRegistry,
  } = modules;
  // Pipe notices go on the image's attachment port, which outlives its Worker channel.
  const attachments = options.processOwner
    ? modules.ownerAttachmentPort(options.processOwner)
    : undefined;
  const fsCodecOptions = options.importSocket ? { importSocket: options.importSocket } : undefined;
  const pipes = new WorkerPipeHost({
    allocateShared: options.allocateShared,
    transport,
    ...(attachments ? { notice: (handle) => attachments.postPipe(handle) } : {}),
    fallback: createFilesystemDescriptorCodec(fs, fsCodecOptions),
    registry: workerProcessPipeRegistry(transport),
  });
  const descriptors = wasi.descriptors;

  // Exec describes its descriptors and holds nothing new: the page mints the successor's
  // identity and lane, clones its kernel fds and retains its pipe ends before the commit.
  const prepareExec: NonNullable<WorkerProcessClientOptions["prepareExec"]> = (keptFds) => {
    checkActive();
    const data = executor.spawnData?.();
    checkActive();
    const keptSet = new SetConstructor<number>();
    for (let i = 0; i < keptFds.length; i++) setAdd(keptSet, keptFds[i]!);
    return {
      commit: () => options.onExecCommit({ keptFds: keptSet }),
      data: {
        ...data,
        pipeRegistry: pipes.registry.handle(),
        ttyTable: { buffer: modules.workerProcessTtyTable(transport) },
      },
      codec: createRuntimeTerminalCodec({
        fallback: pipes.codec(createFilesystemDescriptorCodec(fs, fsCodecOptions)),
      }),
    };
  };

  // Spawn describes its descriptors like exec: the process owner retains the child's pipe
  // ends, SPAWN_FDS clones its kernel fds and the page attaches its filesystem.
  const describeSpawn: NonNullable<WorkerProcessClientOptions["describeSpawn"]> = (processKind) => {
    checkActive();
    const data = executor.spawnData?.();
    checkActive();
    return {
      ...(data === undefined ? {} : { data }),
      codec: createRuntimeTerminalCodec({
        fallback: pipes.codec(createFilesystemDescriptorCodec(fs, fsCodecOptions)),
      }),
      ...(processKind === "thread" ? { spawned: () => options.onThreadSpawn() } : {}),
    };
  };

  return {
    transport,
    descriptors,
    // Terminal provenance takes priority even when its resolved stream is a PipeEndpoint.
    codec: createRuntimeTerminalCodec({
      fallback: pipes.codec(undefined, options.ttyTransport),
      descriptors,
      resolveTerminal: executor.resolveTerminal
        ? (target) => transferStdio(executor.resolveTerminal!(target), options.discardedStdio)
        : undefined,
      output:
        options.hostOutput ??
        deliveredTerminalOutput((target, data) =>
          options.output(target === 2 ? "stderr" : "stdout", data),
        ),
      checkActive: checkIoActive,
    }),
    postMessage,
    allocateShared: options.allocateShared,
    createPipe: () => {
      checkActive();
      return pipes.createPipe();
    },
    revokeProcess: (pid) => pipes.revokeProcess(pid),
    registerRevocation: (hook) => {
      listenAbort(cancellation.signal, hook);
      return () => unlistenAbort(cancellation.signal, hook);
    },
    prepareExec,
    describeSpawn,
    ...(options.processOwner ? { processOwner: options.processOwner } : {}),
  };
}

function transferStdio(stream: Stream | undefined, discarded: Stream[]): Stream | undefined {
  if (stream === undefined) return;
  for (let index = discarded.length - 1; index >= 0; index--) {
    if (discarded[index] !== stream) continue;
    discarded[index] = discarded[discarded.length - 1]!;
    discarded.length--;
  }
  return stream;
}

export function adoptStdio(descriptors: Wasi["descriptors"], discarded: Stream[]): void {
  for (let index = discarded.length - 1; index >= 0; index--) {
    const stream = discarded[index]!;
    if (descriptors.hasResource(stream)) transferStdio(stream, discarded);
  }
}

/** Child descriptor numbers the process's bindings reserve before preopens are placed. */
export function bindingTargets(
  transport: WorkerProcessTransport | undefined,
  network?: Preview1NetworkConnection,
  hostCallFd?: number,
): number[] {
  const fds: number[] = [];
  if (transport)
    for (let index = 0; index < transport.bindings.length; index++)
      arrayAppend(fds, transport.bindings[index]!.fd);
  if (!network) return fds;
  for (let index = 0; index < network.sockets.length; index++) {
    const fd = network.sockets[index]!.fd;
    if (fd === hostCallFd)
      throw new ExecutableFormatError("socket descriptor collides with executor.hostCallFd");
    arrayAppend(fds, fd);
  }
  return fds;
}

export function installProcessImports(
  target: Record<string, (...args: number[]) => number | void>,
  imports: ProcessABI["imports"],
  checkActive: () => void,
  observedPoll: ReturnType<typeof observePipePoll> | undefined,
): void {
  const entries = objectEntries(imports);
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index]!;
    const name = entry[0];
    const call = name === "poll" && observedPoll ? observedPoll.wrap(entry[1]) : entry[1];
    target[name] = (...args) => {
      checkActive();
      const result = call(...args);
      checkActive();
      return result;
    };
  }
}

export async function prepareKernelSockets(options: {
  readonly socketLane: SocketLaneConnection | undefined;
  readonly netImports: Record<string, (...args: number[]) => number>;
  readonly host: FilesystemClient;
  readonly descriptors: Wasi["descriptors"];
  readonly hostCallFd: number | undefined;
  readonly getMemory: () => WebAssembly.Memory | undefined;
  readonly checkActive: () => void;
  readonly interruptPending: (() => boolean) | undefined;
  readonly isThreadMember: boolean;
  readonly runtimeState: { readonly signals: SignalTransport } | null;
  readonly defaultSignal: (signal: number) => void;
}) {
  if (!options.socketLane) return undefined;
  const { bootstrapWorkerKernelSockets } = await import("./socket-abi.js");
  options.checkActive();
  const signals = options.runtimeState?.signals;
  return bootstrapWorkerKernelSockets({
    connection: options.socketLane,
    host: options.host,
    descriptors: options.descriptors,
    hostCallFd: options.hostCallFd,
    netImports: options.netImports,
    memory: () => {
      options.checkActive();
      const mem = options.getMemory();
      if (!mem) throw new ExecutableFormatError("process memory is not bound");
      return mem;
    },
    checkActive: options.checkActive,
    interruptPending: options.interruptPending ?? (() => false),
    raiseSigpipe: () => {
      if (options.isThreadMember) return;
      if (signals) requestSignal(signals, Signal.SIGPIPE);
      else options.defaultSignal(Signal.SIGPIPE);
    },
  });
}

export function workerSignalProbe(
  runtimeState: { readonly signals: SignalTransport } | null,
  executor: { interruptPending?(): boolean },
): (() => boolean) | undefined {
  if (runtimeState) return () => signalPending(runtimeState.signals);
  if (executor.interruptPending) return () => executor.interruptPending!();
  return undefined;
}

export function socketImporter(
  kernelSockets: { importSocket(_k: number, h: number): Stream } | undefined,
): ((kernelFd: number, handle: number) => Stream) | undefined {
  return kernelSockets?.importSocket;
}

export function disposeKernelSockets(
  kernelSockets: { dispose(): void } | undefined,
  releasePort: () => void,
): void {
  if (kernelSockets) kernelSockets.dispose();
  else releasePort();
}

export function socketWait(checkActive: () => void): (word: Int32Array, expected: number) => void {
  return (word, expected) => {
    checkActive();
    assertTerminalWaitAllowed();
    controlWait(word, 0, expected, 10);
    checkActive();
  };
}

export function captureNetworkPort(
  connection: { readonly port: MessagePort } | undefined,
): () => void {
  if (!connection) return () => {};
  const port = connection.port;
  let closed = false;
  return () => {
    if (closed) return;
    closed = true;
    closePort(port);
  };
}
