import { KernelSocketTable } from "../../browser/net/endpoints.js";
import { NetNamespace } from "../../browser/net/namespace.js";
import type { NetConnect } from "../../browser/net/outbound.js";
import {
  encodeWireSockAddr,
  NET_DOMAIN_INET4,
  NET_LANE_BYTES,
  NET_PROTO_TCP,
  NET_TYPE_STREAM,
  NET_WORD_PARK,
} from "../../browser/net/socket-lane-layout.js";
import {
  KernelSocketRouter,
  type AttachedSocketLaneHandle,
  type SocketKernelBridge,
} from "../../browser/net/socket-router.js";
import { SharedFilesystem } from "../../browser/shared-fs.js";
import { directoryState } from "../../proc/directory.js";
import { outcomeWord, serializeOutcome } from "../../proc/outcome.js";
import type { SignalTransport } from "../../proc/signals.js";
import type { VfsIdentity } from "../../vfs/runtime-bridge.js";
import type { SocketWorkerCommandBody, SocketWorkerInit } from "./n1-socket-worker.js";

const WORKER_URL = new URL("./n1-socket-worker.ts", import.meta.url);

interface SignalFixture {
  readonly transport: SignalTransport;
  readonly init: NonNullable<SocketWorkerInit["signals"]>;
  readonly park: Int32Array;
}

export interface SocketWorkerRig {
  readonly identity: VfsIdentity;
  readonly laneSab: SharedArrayBuffer;
  readonly park: Int32Array;
  readonly attached: AttachedSocketLaneHandle;
  readonly signals: SignalFixture | undefined;
  call<T = unknown>(cmd: SocketWorkerCommandBody): Promise<T>;
  dispose(): Promise<void>;
}

interface SpawnSocketWorkerOptions {
  readonly connect?: NetConnect;
  readonly withSignals?: boolean;
  readonly isThreadMember?: boolean;
  readonly siblingOf?: VfsIdentity;
  readonly directorySignals?: {
    readonly directory: SharedArrayBuffer;
    readonly slot: number;
    readonly pid: number;
  };
  readonly restartPolicy?: "eintr" | "restart-allowed";
  readonly memoryPages?: number;
  readonly imageKey?: number;
  readonly parkSab?: SharedArrayBuffer;
  readonly waitStats?: SharedArrayBuffer;
}

export interface NetTestHarness {
  readonly fs: SharedFilesystem;
  readonly ns: NetNamespace;
  readonly sockets: KernelSocketTable;
  readonly router: KernelSocketRouter;
  spawnWorker(opts?: SpawnSocketWorkerOptions): Promise<SocketWorkerRig>;
  dispose(): Promise<void>;
}

function buildSignalFixture(
  park: Int32Array,
  opts?: SpawnSocketWorkerOptions,
): SignalFixture | undefined {
  if (opts?.directorySignals) {
    const ds = directoryState(opts.directorySignals);
    return {
      transport: { ...ds.signals, park },
      park,
      init: opts.directorySignals,
    };
  }
  if (!opts?.withSignals) return undefined;
  const signalState = new SharedArrayBuffer(65 * 4);
  const interrupt = new SharedArrayBuffer(4);
  const requestedSignal = new SharedArrayBuffer(4);
  const outcome = outcomeWord();
  return {
    transport: {
      signalState: new Int32Array(signalState),
      interrupt: new Int32Array(interrupt),
      requestedSignal: new Int32Array(requestedSignal),
      outcome,
      park,
    },
    park,
    init: {
      signalState,
      interrupt,
      requestedSignal,
      outcome: serializeOutcome(outcome),
      ...(opts.isThreadMember ? { isThreadMember: true } : {}),
    },
  };
}

export interface RawSocketWorkerClient {
  readonly worker: Worker;
  pendingCount(): number;
  call<T = unknown>(cmd: SocketWorkerCommandBody): Promise<T>;
}

/** Launch `n1-socket-worker.ts` with an explicit `SocketWorkerInit` payload and return its RPC handle. */
export async function launchSocketWorkerClient(
  initMsg: SocketWorkerInit,
): Promise<RawSocketWorkerClient> {
  const worker = new Worker(WORKER_URL.href, { type: "module" });
  const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  const ready = Promise.withResolvers<void>();
  let nextId = 1;
  worker.onerror = (event: ErrorEvent) => {
    const err = new Error(event.message || String(event.error ?? "worker error"));
    ready.reject(err);
    for (const entry of pending.values()) entry.reject(err);
    pending.clear();
  };
  worker.onmessage = (event: MessageEvent) => {
    const data = event.data as
      | { type: "ready" }
      | { type: "init-error"; error: string }
      | { id: number; ok: boolean; result?: unknown; error?: string };
    if ("type" in data) {
      if (data.type === "ready") ready.resolve();
      else ready.reject(new Error(data.error));
      return;
    }
    const entry = pending.get(data.id);
    if (!entry) return;
    pending.delete(data.id);
    if (data.ok) entry.resolve(data.result);
    else entry.reject(new Error(data.error ?? "worker command failed"));
  };
  worker.postMessage(initMsg, [initMsg.filesystem.port, initMsg.socketLane.port]);
  await ready.promise;
  return {
    worker,
    pendingCount: () => pending.size,
    call<T>(cmd: SocketWorkerCommandBody): Promise<T> {
      const id = nextId++;
      const deferred = Promise.withResolvers<T>();
      pending.set(id, {
        resolve: deferred.resolve as (value: unknown) => void,
        reject: deferred.reject,
      });
      worker.postMessage({ ...cmd, id });
      return deferred.promise;
    },
  };
}

export async function createNetHarness(opts?: {
  readonly wrapBridge?: (base: SocketKernelBridge) => SocketKernelBridge;
}): Promise<NetTestHarness> {
  const fs = new SharedFilesystem({ storage: "memory" });
  await fs.ready();
  const ns = await NetNamespace.create();
  const sockets = new KernelSocketTable(ns);
  const baseBridge = fs.socketKernelBridge();
  const bridge = opts?.wrapBridge ? opts.wrapBridge(baseBridge) : baseBridge;
  const router = await KernelSocketRouter.create({
    sockets,
    fs: bridge,
    allocatePinTable: (len) => new SharedArrayBuffer(len),
    releasePinTable: () => {},
  });
  const unsubClosed = fs
    .socketKernelBridge()
    .onSocketLastFdClosed((endpointId) => sockets.onLastFdClosed(endpointId));
  const unsubRef = fs
    .socketKernelBridge()
    .onSocketLastRefDrop((endpointId) => sockets.onLastRef(endpointId));
  const workers: SocketWorkerRig[] = [];

  const spawnWorker: NetTestHarness["spawnWorker"] = async (wOpts) => {
    const isSibling = wOpts?.siblingOf !== undefined;
    const identity = wOpts?.siblingOf ?? fs.createIdentity();
    const fsConn = isSibling ? fs.connectSibling(identity) : fs.connect(identity);
    const laneSab = new SharedArrayBuffer(NET_LANE_BYTES);
    const park = wOpts?.parkSab
      ? new Int32Array(wOpts.parkSab, 0, 1)
      : new Int32Array(laneSab, NET_WORD_PARK * 4, 1);
    const ch = new MessageChannel();
    const attached = await router.attachWorker({
      context: identity.contextKey,
      slotTable: identity.slotTable!,
      lane: laneSab,
      port: ch.port1,
      ...(wOpts?.parkSab ? { park: wOpts.parkSab } : {}),
      ...(wOpts?.connect ? { egress: { connect: wOpts.connect } } : {}),
      ...(wOpts?.imageKey !== undefined ? { imageKey: wOpts.imageKey } : {}),
    });

    const sigFixture = buildSignalFixture(park, wOpts);
    const { worker, call, pendingCount } = await launchSocketWorkerClient({
      type: "init",
      filesystem: fsConn,
      socketLane: { lane: laneSab, port: ch.port2 },
      ...(wOpts?.parkSab ? { park: wOpts.parkSab } : {}),
      ...(wOpts?.waitStats ? { waitStats: wOpts.waitStats } : {}),
      ...(sigFixture ? { signals: sigFixture.init } : {}),
      ...(wOpts?.restartPolicy ? { restartPolicy: wOpts.restartPolicy } : {}),
      ...(wOpts?.memoryPages ? { memoryPages: wOpts.memoryPages } : {}),
    });

    let disposed = false;
    const rig: SocketWorkerRig = {
      identity,
      laneSab,
      park,
      attached,
      signals: sigFixture,
      call,
      async dispose() {
        if (disposed) return;
        disposed = true;
        await attached.detach();
        if (pendingCount() === 0) {
          try {
            await call({ op: "dispose" });
          } catch {
            /* Worker may already be terminating. */
          }
        }
        worker.terminate();
        if (isSibling) {
          fs.detachSibling(fsConn);
          return;
        }
        await fs.quiesce(identity);
        await fs.reap(identity);
      },
    };
    workers.push(rig);
    return rig;
  };

  return {
    fs,
    ns,
    sockets,
    router,
    spawnWorker,
    async dispose() {
      // Dispose in reverse spawn order so sibling lanes detach before their owning identity is reaped.
      for (const w of workers.splice(0).reverse()) await w.dispose();
      unsubClosed();
      unsubRef();
      await router.dispose();
      sockets.dispose();
      ns.dispose();
      await fs.dispose();
    },
  };
}

/** Open, bind (`127.0.0.1:0`), listen, and return `{ fd, addr }` on a test Worker. */
export async function startLoopbackListener(
  worker: SocketWorkerRig,
  backlog = 8,
): Promise<{ readonly fd: number; readonly addr: Uint8Array }> {
  const srv = await worker.call<{ errno: number; fd: number }>({
    op: "socket",
    domain: NET_DOMAIN_INET4,
    type: NET_TYPE_STREAM,
    protocol: NET_PROTO_TCP,
  });
  await worker.call({
    op: "bind",
    fd: srv.fd,
    addr: encodeWireSockAddr({ domain: 1, address: "127.0.0.1", port: 0 })!,
  });
  await worker.call({ op: "listen", fd: srv.fd, backlog });
  const bound = await worker.call<{ errno: number; addr: Uint8Array }>({
    op: "getsockname",
    fd: srv.fd,
    bufLen: 32,
  });
  return { fd: srv.fd, addr: bound.addr };
}
