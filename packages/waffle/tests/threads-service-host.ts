import { encodeBytePath } from "../vfs/bytes.js";
import { DevfsDriver } from "../vfs/devfs.js";
import { VfsEngine } from "../vfs/engine.js";
import { KernelProcessTable } from "../vfs/kernel/process-table.js";
import { TmpfsBudget, TmpfsDriver } from "../vfs/tmpfs.js";
import { VfsKernelDispatcher } from "../vfs/transport/kernel-dispatcher.js";
import { LaneSupervisor } from "../vfs/transport/supervisor.js";
import type {
  AppliedMutation,
  CallerContext,
  ContentRoot,
  InodeId,
  PreparedMutation,
} from "../vfs/types.js";

/** The legacy shared page: one 64 KiB file the guest reads and grows. */
const FILE_BYTES = 65536;

export interface HostStart {
  readonly kind: "start";
  readonly mode: "cold" | "growth";
  readonly laneId: number;
  readonly context: number;
  readonly sab: SharedArrayBuffer;
  readonly slotTable?: SharedArrayBuffer;
  readonly port: MessagePort;
  /** A sibling lane of the same process, served like a thread's own lane. */
  readonly sibling?: {
    readonly laneId: number;
    readonly sab: SharedArrayBuffer;
    readonly port: MessagePort;
  };
}
export type HostCommand = HostStart | { kind: "release" | "stop" };
export type HostEvent = { kind: "ready" | "held" | "stopped" } | { kind: "error"; message: string };

const send = (event: HostEvent) => self.postMessage(event);
const released = Promise.withResolvers<void>();
async function hold() {
  send({ kind: "held" });
  await released.promise;
}

/**
 * Holds kernel data I/O the way a slow persistent store would: every file read in `cold` mode,
 * and the first file write in `growth` mode, wait for the page's `release`.
 */
class HeldTmpfsDriver extends TmpfsDriver {
  holdReads = false;
  holdNextWrite = false;

  override async readRange(
    context: CallerContext,
    inode: InodeId,
    offset: bigint,
    into: Uint8Array,
  ): Promise<number> {
    if (this.holdReads) await hold();
    return super.readRange(context, inode, offset, into);
  }

  override async readPages(
    revision: ContentRoot,
    startPage: bigint,
    pageCount: number,
  ): Promise<readonly Uint8Array[]> {
    if (this.holdReads) await hold();
    return super.readPages(revision, startPage, pageCount);
  }

  override async apply(context: CallerContext, tx: PreparedMutation): Promise<AppliedMutation> {
    if (tx.kind === "write" && this.holdNextWrite) {
      this.holdNextWrite = false;
      await hold();
    }
    return super.apply(context, tx);
  }
}

let dispatcher: VfsKernelDispatcher | undefined;

async function start(message: HostStart) {
  const caller: CallerContext = {
    uid: 1000,
    gid: 1000,
    groups: [],
    contextKey: message.context,
    umask: 0,
  };
  const budget = new TmpfsBudget(64 * 1024 * 1024);
  const engine = new VfsEngine({ tmpfsBudget: budget });
  const driver = new HeldTmpfsDriver({
    volumeId: "threads-service",
    budget,
    rootMode: 0o700,
    uid: 1000,
    gid: 1000,
  });
  await engine.mount({ at: "/", driver, type: "tmpfs" });
  await engine.mount({ at: "/dev", driver: new DevfsDriver(), createMountPoint: true });
  const file = await engine.openPath(
    encodeBytePath("/file"),
    { access: "write", create: true, exclusive: true, mode: 0o600 },
    caller,
  );
  try {
    await file.write(new Uint8Array(FILE_BYTES).fill(65), { offset: 0n });
  } finally {
    await file.close();
  }
  driver.holdReads = message.mode === "cold";
  driver.holdNextWrite = message.mode === "growth";
  const supervisor = new LaneSupervisor();
  dispatcher = new VfsKernelDispatcher(engine, supervisor, {
    processTable: new KernelProcessTable(engine),
    useWaitAsyncDoorbell: true,
  });
  const admitted = supervisor.registerExternalLane(message.laneId, message.sab);
  dispatcher.attachLane(admitted.view, message.port, { caller, slotTable: message.slotTable });
  if (message.sibling) {
    const sibling = supervisor.registerExternalLane(message.sibling.laneId, message.sibling.sab);
    dispatcher.attachLane(sibling.view, message.sibling.port, {
      caller,
      slotTable: message.slotTable,
    });
  }
  send({ kind: "ready" });
}

async function command(message: HostCommand) {
  if (message.kind === "start") return start(message);
  if (message.kind === "release") return released.resolve();
  released.resolve();
  await dispatcher?.close();
  send({ kind: "stopped" });
}

self.onmessage = ({ data }: MessageEvent<HostCommand>) => {
  void command(data).catch((error: unknown) =>
    send({ kind: "error", message: error instanceof Error ? error.message : String(error) }),
  );
};
