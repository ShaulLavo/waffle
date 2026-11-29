import type { FileHandle } from "../../core/filesystem.js";
import { readOutcome } from "../../proc/outcome.js";
import type { ProcessContext } from "../../proc/types.js";
import type { WorkerProcessBroker } from "../../proc/worker-broker.js";
import type { RuntimeNetworkPathScope } from "../net/runtime.js";
import { isRevoked, type FilesystemIdentity } from "../../fs/protocol.js";
import { createFilesystemDescriptorCodec } from "../../proc/filesystem-codec.js";
import {
  workerProcessState,
  type WorkerDescriptorCodec,
  type WorkerProcessTransport,
} from "../../proc/worker-client.js";
import type { WorkerPipeBroker } from "../../proc/worker-pipes.js";
import { createRuntimeTerminalCodec } from "../runtime-terminals.js";
import { deliveredTerminalOutput } from "../terminal-output.js";
import type { BrowserProcessBrokerOptions } from "./contracts.js";
import type { TerminalOutputs } from "./terminal-outputs.js";

export function filesystemIdentity(transport: WorkerProcessTransport): FilesystemIdentity {
  const identity = (transport.data as { filesystem?: FilesystemIdentity } | undefined)?.filesystem;
  if (
    !identity ||
    typeof identity !== "object" ||
    !Number.isSafeInteger(identity.owner) ||
    identity.owner <= 0 ||
    ![
      identity.epoch,
      identity.signal,
      identity.shared,
      identity.capabilities,
      identity.sections,
      identity.ownerStates,
      identity.requestBudget,
    ].every((buffer) => buffer instanceof SharedArrayBuffer && buffer.byteLength >= 4) ||
    identity.ownerStates.byteLength < (identity.owner + 1) * 4 ||
    !Array.isArray(identity.revocations) ||
    !identity.revocations.length ||
    !identity.revocations.every(
      (buffer) => buffer instanceof SharedArrayBuffer && buffer.byteLength >= 4,
    ) ||
    !Array.isArray(identity.segments) ||
    !identity.segments.every((buffer) => buffer instanceof SharedArrayBuffer) ||
    !Array.isArray(identity.reservations) ||
    !Number.isFinite(identity.maxBytes)
  )
    throw new TypeError("runtime process has no valid filesystem identity");
  return identity;
}

/** Binds admitted filesystem descriptors and discards rejected tokens without trusting metadata. */
export class DescriptorTransport {
  private cleanupCodec?: WorkerDescriptorCodec;

  constructor(
    private readonly options: Pick<BrowserProcessBrokerOptions, "filesystem">,
    private readonly pipes: WorkerPipeBroker,
    private readonly terminalOutputs: TerminalOutputs,
  ) {}

  forProcess(transport: WorkerProcessTransport) {
    return this.pipes.codec(
      createRuntimeTerminalCodec({
        fallback: createFilesystemDescriptorCodec(filesystemIdentity(transport), undefined, () =>
          this.options.filesystem.sweep?.(),
        ),
        output: deliveredTerminalOutput((target, data) => {
          const destination = this.terminalOutputs.forProcess(workerProcessState(transport).pid);
          return destination ? destination(target, data) : data.length;
        }),
      }),
    );
  }
  discard() {
    return (this.cleanupCodec ??= this.pipes.codec(
      createRuntimeTerminalCodec({
        fallback: createFilesystemDescriptorCodec(undefined, undefined, () =>
          this.options.filesystem.sweep?.(),
        ),
      }),
    ));
  }
}

export function admittedNetworkPath(
  processes: WorkerProcessBroker,
  context: ProcessContext,
  directory: FileHandle,
): RuntimeNetworkPathScope {
  if (!Number.isSafeInteger(directory) || directory < 0)
    throw new TypeError("Network path scope requires a directory handle");
  const transport = processes.get(context.pid);
  if (!transport) throw new Error("process has no admitted worker transport");
  const state = workerProcessState(transport);
  if (state.parentPid !== context.parentPid || state.job !== context.job)
    throw new Error("process context does not match its admitted transport");
  if (readOutcome(context.outcome)) throw new Error("process has already exited");
  const filesystem = filesystemIdentity(transport);
  if (isRevoked(filesystem)) throw new Error("process filesystem is revoked");
  return Object.freeze({ filesystem, directory });
}
