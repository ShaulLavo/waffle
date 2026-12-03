import type { Wasi, Stream } from "../../core/index.js";
import type { ProcessABI } from "../../proc/abi.js";
import {
  VFS_LANE_BYTES,
  revokeVfsIdentity as revokeFilesystem,
  type VfsRuntimeClient as FilesystemClient,
  type createProcessVfsIdentity as createProcessFilesystemIdentity,
} from "../../vfs/runtime-bridge.js";
import {
  arrayAppend,
  listenAbort,
  objectEntries,
  SetConstructor,
  setAdd,
  unlistenAbort,
} from "../../proc/intrinsics.ts";
import { ExecutableFormatError } from "../../proc/start-failure.js";
import type {
  WorkerProcessClientOptions,
  WorkerProcessMessage,
  WorkerProcessTransport,
  workerProcessPipeRegistry,
} from "../../proc/worker-client.js";
import type { WorkerPipeHost } from "../../proc/worker-pipes.js";
import type { createFilesystemDescriptorCodec } from "../../proc/filesystem-codec.js";
import type { Preview1NetworkConnection } from "../preview1-network-types.js";
import type { createRuntimeTerminalCodec } from "../runtime-terminals.js";
import type { observePipePoll } from "../operations/guest.js";
import { deliveredTerminalOutput, type TerminalOutputWriter } from "../terminal-output.js";
import type { WorkerExecutor } from "../worker.js";

export interface ExecDescriptorHandoff {
  readonly successorOwner: number;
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
}

interface ProcessBindingModules {
  WorkerPipeHost: typeof WorkerPipeHost;
  createFilesystemDescriptorCodec: typeof createFilesystemDescriptorCodec;
  createProcessFilesystemIdentity: typeof createProcessFilesystemIdentity;
  createRuntimeTerminalCodec: typeof createRuntimeTerminalCodec;
  workerProcessPipeRegistry: typeof workerProcessPipeRegistry;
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
    createProcessFilesystemIdentity,
    createRuntimeTerminalCodec,
    workerProcessPipeRegistry,
  } = modules;
  // Child lanes come out of this process's admitted control grant, never an uncharged buffer.
  const allocateLane = () => options.allocateShared(VFS_LANE_BYTES);
  const pipes = new WorkerPipeHost({
    allocateShared: options.allocateShared,
    transport,
    postMessage,
    fallback: createFilesystemDescriptorCodec(fs),
    registry: workerProcessPipeRegistry(transport),
  });
  const descriptors = wasi.descriptors;

  const prepareExec: NonNullable<WorkerProcessClientOptions["prepareExec"]> = (
    _pid,
    cleanupFailed,
    keptFds,
  ) => {
    checkActive();
    const end = fs.beginTransfer();
    let filesystem: ReturnType<typeof createProcessFilesystemIdentity> | undefined;
    const cancel = () => releaseTransferFilesystem(filesystem);
    try {
      const data = executor.spawnData?.();
      checkActive();
      const posixOwner = fs.connection.posixOwner ?? fs.connection.owner;
      filesystem = createProcessFilesystemIdentity(fs.connection, posixOwner, allocateLane);
      const keptSet = new SetConstructor<number>();
      if (keptFds) {
        for (let i = 0; i < keptFds.length; i++) setAdd(keptSet, keptFds[i]!);
      }
      const successorOwner = filesystem.owner;
      return {
        cancel,
        commit: () => options.onExecCommit({ successorOwner, keptFds: keptSet }),
        release: end,
        data: { ...data, filesystem, pipeRegistry: pipes.registry.handle() },
        codec: createRuntimeTerminalCodec({
          fallback: pipes.codec(createFilesystemDescriptorCodec(fs, filesystem), true),
        }),
      };
    } catch (error) {
      try {
        rollbackTransfer(cancel, cleanupFailed);
      } finally {
        end();
      }
      throw error;
    }
  };

  const prepareSpawn: NonNullable<WorkerProcessClientOptions["prepareSpawn"]> = (
    pid,
    cleanupFailed,
    processKind,
  ) => {
    checkActive();
    let filesystem: ReturnType<typeof createProcessFilesystemIdentity> | undefined;
    let enrolled = false;
    const cancel = () => {
      releaseTransferFilesystem(filesystem);
      if (enrolled) pipes.registry.collectProcess(pid);
    };
    try {
      const data = executor.spawnData?.();
      checkActive();
      pipes.registry.registerProcess(pid);
      enrolled = true;
      const threadSpawn = processKind === "thread";
      const posixOwner = threadSpawn
        ? (fs.connection.posixOwner ?? fs.connection.owner)
        : undefined;
      filesystem = createProcessFilesystemIdentity(fs.connection, posixOwner, allocateLane);
      const childOwner = filesystem.owner;
      return {
        cancel,
        commit: threadSpawn
          ? () => {
              options.onThreadSpawn();
              if (fs.locks.hasActivePosixLocks?.()) fs.locks.handoffPosix?.(childOwner);
            }
          : undefined,
        data: { ...data, filesystem, pipeRegistry: pipes.registry.handle() },
        codec: createRuntimeTerminalCodec({
          fallback: pipes.codec(createFilesystemDescriptorCodec(fs, filesystem)),
        }),
      };
    } catch (error) {
      rollbackTransfer(cancel, cleanupFailed);
      throw error;
    }
  };

  return {
    transport,
    descriptors,
    // Terminal provenance takes priority even when its resolved stream is a PipeEndpoint.
    codec: createRuntimeTerminalCodec({
      fallback: pipes.codec(),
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
    // A guest Worker parks on the process wake while the page owner serves its request.
    blocking: true,
    createPipe: () => {
      checkActive();
      return pipes.createPipe();
    },
    createPty: (cols, rows) => {
      checkActive();
      return pipes.createPty(cols, rows);
    },
    revokeProcess: (pid) => pipes.revokeProcess(pid),
    registerRevocation: (hook) => {
      listenAbort(cancellation.signal, hook);
      return () => unlistenAbort(cancellation.signal, hook);
    },
    prepareExec,
    beginSpawnTransfer: () => fs.beginTransfer(),
    prepareSpawn,
  };
}

function releaseTransferFilesystem(
  filesystem: ReturnType<typeof createProcessFilesystemIdentity> | undefined,
): void {
  if (!filesystem) return;
  revokeFilesystem(filesystem);
}

function rollbackTransfer(
  cancel: () => void,
  cleanupFailed: ((error: unknown) => void) | undefined,
) {
  try {
    cancel();
  } catch (cleanup) {
    cleanupFailed?.(cleanup);
  }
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
