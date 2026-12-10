import { closeProcess } from "./dispatcher-probes.js";
import { VfsEngine } from "../../vfs/engine.js";
import { KernelProcessTable } from "../../vfs/kernel/process-table.js";
import {
  allocateVfsIdentity,
  createIdentityAllocator,
  type VfsConnection,
} from "../../vfs/runtime-bridge.js";
import { TmpfsBudget, TmpfsDriver } from "../../vfs/tmpfs.js";
import { VfsGuestClient } from "../../vfs/transport/guest-client.js";
import { VfsKernelDispatcher } from "../../vfs/transport/kernel-dispatcher.js";
import { LaneSupervisor } from "../../vfs/transport/supervisor.js";
import type { CallerContext } from "../../vfs/types.js";
import { TestVfs } from "../vfs-test-fs.js";
import type { WatchGuestReply, WatchGuestRequest } from "./watch-kernel-guest.js";

const USER: Omit<CallerContext, "contextKey"> = { uid: 1000, gid: 1000, groups: [], umask: 0o022 };

/** One guest process in a Worker driving its own VFS lane synchronously. */
export interface WatchGuestWorker {
  readonly connection: VfsConnection;
  readonly worker: Worker;
  /** Send one request and wait for its reply. */
  call(request: WatchGuestRequest): Promise<WatchGuestReply>;
  /** Resolves once the worker has fully stopped. */
  readonly stopped: Promise<void>;
}

/**
 * A real VFS kernel (engine, process table, dispatcher) in the test thread, so a test can observe
 * the kernel's live watch subscriptions while guests in Workers use the synchronous WASI path.
 */
export async function createWatchKernel() {
  const budget = new TmpfsBudget(64 * 1024 * 1024);
  const engine = new VfsEngine({ tmpfsBudget: budget });
  const supervisor = new LaneSupervisor();
  const processTable = new KernelProcessTable(engine);
  const dispatcher = new VfsKernelDispatcher(engine, supervisor, {
    processTable,
    useWaitAsyncDoorbell: true,
  });
  const driver = new TmpfsDriver({
    volumeId: "watch-kernel",
    budget,
    rootMode: 0o755,
    uid: 1000,
    gid: 1000,
  });
  await engine.mount({ at: "/", driver, type: "tmpfs" });
  const allocator = createIdentityAllocator();
  const rootRevocation = new SharedArrayBuffer(4);
  const workers = new Set<Worker>();

  const connect = (): VfsConnection => {
    const identity = allocateVfsIdentity({
      allocator,
      ownerEpoch: 1,
      rootRevocation,
      caller: USER,
    });
    const admitted = supervisor.registerExternalLane(identity.laneId, identity.sab);
    const channel = new MessageChannel();
    dispatcher.attachLane(admitted.view, channel.port1, {
      caller: identity.caller,
      slotTable: identity.slotTable,
    });
    return { ...identity, port: channel.port2 };
  };

  /** An asynchronous client in the test thread, standing in for the page. */
  const page = (): VfsGuestClient => {
    const connection = connect();
    return new VfsGuestClient({
      laneId: connection.laneId,
      sab: connection.sab,
      doorbellPort: connection.port,
      ownerEpoch: connection.ownerEpoch,
      caller: connection.caller,
    });
  };

  const spawn = async (): Promise<WatchGuestWorker> => {
    const connection = connect();
    const worker = new Worker(new URL("./watch-kernel-guest.ts", import.meta.url).href);
    workers.add(worker);
    const stopped = new Promise<void>((resolve) => {
      worker.addEventListener("close", () => resolve(), { once: true });
    });
    const replies: ((reply: WatchGuestReply) => void)[] = [];
    let failure: Error | undefined;
    worker.onmessage = ({ data }: MessageEvent<WatchGuestReply>) => replies.shift()?.(data);
    worker.onerror = (event) => {
      failure = event.error instanceof Error ? event.error : new Error(event.message);
    };
    const call = (request: WatchGuestRequest) =>
      new Promise<WatchGuestReply>((resolve, reject) => {
        if (failure) return reject(failure);
        replies.push(resolve);
        worker.postMessage(request);
      });
    const ready = new Promise<void>((resolve) => replies.push(() => resolve()));
    worker.postMessage({ op: "connect", connection }, [connection.port]);
    await ready;
    return { connection, worker, call, stopped };
  };

  return {
    engine,
    driver,
    processTable,
    dispatcher,
    connect,
    page,
    spawn,
    /** Live kernel watch subscriptions (guest, page and rooted watches alike). */
    subscriptions: () => engine.watches.size,
    /** Reap a guest process as the runtime does after its Worker stops. */
    exit: (pid: number) => closeProcess(dispatcher, pid),
    async close() {
      for (const worker of workers) worker.terminate();
      await dispatcher.close();
    },
  };
}

export type WatchKernel = Awaited<ReturnType<typeof createWatchKernel>>;

/** Write `bytes` to `path` through an asynchronous lane, creating or truncating it. */
export async function writeThrough(
  client: VfsGuestClient,
  path: string,
  bytes: Uint8Array,
): Promise<void> {
  const fd = await client.open(path, {
    access: "write",
    create: true,
    truncate: true,
  });
  try {
    await client.writev(fd, [bytes]);
  } finally {
    await client.closeFd(fd);
  }
}

/** Shared watch test lifecycle tracker for synchronous `TestVfs` and live `WatchKernel` instances. */
export function createWatchTestScope() {
  const cleanup: (() => void | Promise<void>)[] = [];
  return {
    add(stop: () => void | Promise<void>): void {
      cleanup.push(stop);
    },
    async dispose(): Promise<void> {
      for (const stop of cleanup.splice(0).reverse()) await stop();
    },
    vfs(): TestVfs {
      const fs = new TestVfs();
      cleanup.push(() => fs.close());
      return fs;
    },
    async kernel(): Promise<WatchKernel> {
      const created = await createWatchKernel();
      cleanup.push(() => created.close());
      return created;
    },
  };
}
