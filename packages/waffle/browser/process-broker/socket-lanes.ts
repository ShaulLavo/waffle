import { bytes, type RuntimeReservations } from "../../memory/reservations.js";
import { isSocketKernelFdToken } from "../../proc/filesystem-codec.js";
import { MessageChannelConstructor } from "../../proc/intrinsics/host.js";
import type { WorkerProcessTransport } from "../../proc/worker-client.js";
import type { VfsIdentity as FilesystemIdentity } from "../../vfs/runtime-bridge.js";
import type { NetConnect } from "../net/outbound.js";
import {
  closeSocketLane,
  NET_LANE_BYTES,
  NET_WORD_PARK,
  type SocketLaneCloseReason,
  type SocketLaneConnection,
} from "../net/socket-lane-layout.js";
import type {
  AttachedSocketLaneHandle,
  KernelSocketRouter,
  SocketForkResumeTarget,
} from "../net/socket-router.js";
import type { WorkerLaunchOptions } from "./contracts.js";

/** Tracks a 68 KiB socket lane SAB and its three I13 alias-holder release witnesses. */
export interface SocketLaneHold {
  readonly lane: SharedArrayBuffer;
  readonly park: Int32Array;
  readonly pagePort: MessagePort;
  readonly guestPort: MessagePort;
  readonly connection: SocketLaneConnection;
  postedToGuest: boolean;
  postedToOwner: boolean;
  guestSettled: boolean;
  guestProven: boolean;
  ownerSettled: boolean;
  routerSettled: boolean;
  detached: boolean;
  released: boolean;
  imageKey?: number;
  router?: KernelSocketRouter;
  attached?: Promise<AttachedSocketLaneHandle | undefined>;
  detachPromise?: Promise<void>;
  unregisterSignalPark?: () => void;
}

export interface SocketLaneBrokerHost {
  readonly reservations: RuntimeReservations;
  readonly activateSocketRouter?: () => Promise<KernelSocketRouter | undefined>;
  readonly currentSocketRouter?: () => KernelSocketRouter | undefined;
  readonly registerSignalPark?: (pid: number, park: Int32Array) => () => void;
  suspended(): boolean;
  report(error: unknown): void;
}

function attachFailureReason(error: unknown): SocketLaneCloseReason {
  if (error instanceof Error && /pin table|reservation|budget|memory/i.test(error.message)) {
    return "nobufs";
  }
  return "io";
}

function moduleImportsRuntimeNet(module: WebAssembly.Module): boolean {
  try {
    const imports = WebAssembly.Module.imports(module);
    for (let i = 0; i < imports.length; i++) {
      if (imports[i]!.module === "runtime_net") return true;
    }
    return false;
  } catch {
    return false;
  }
}

function needsSocketLane(options: WorkerLaunchOptions, transport: WorkerProcessTransport): boolean {
  if (options.networkConnect !== undefined) return true;
  if (moduleImportsRuntimeNet(options.request.module)) return true;
  for (let i = 0; i < transport.resources.length; i++) {
    if (isSocketKernelFdToken(transport.resources[i])) return true;
  }
  return false;
}

function prepareSocketLane(
  host: SocketLaneBrokerHost,
  options: WorkerLaunchOptions,
  transport: WorkerProcessTransport,
  filesystem: FilesystemIdentity,
): SocketLaneHold | undefined {
  if (!host.activateSocketRouter || !filesystem.slotTable) return undefined;
  if (!needsSocketLane(options, transport)) return undefined;
  const lane = host.reservations.buffer("control", {
    kind: "fixed-buffer",
    length: bytes(NET_LANE_BYTES),
  });
  const channel = new MessageChannelConstructor();
  return {
    lane,
    park: new Int32Array(lane, NET_WORD_PARK * 4, 1),
    pagePort: channel.port1,
    guestPort: channel.port2,
    connection: { lane, port: channel.port2 },
    postedToGuest: false,
    postedToOwner: false,
    guestSettled: false,
    guestProven: false,
    ownerSettled: false,
    routerSettled: false,
    detached: false,
    released: false,
  };
}

function attachSocketLane(
  host: SocketLaneBrokerHost,
  hold: SocketLaneHold,
  filesystem: FilesystemIdentity,
  imageKey: number | undefined,
  connect: NetConnect | undefined,
): void {
  const activate = host.activateSocketRouter;
  if (!activate || !filesystem.slotTable || hold.detached) {
    closeSocketLane(hold.lane, "canceled");
    hold.pagePort.close();
    hold.routerSettled = true;
    tryReleaseSocketLane(host, hold);
    return;
  }
  hold.attached = activate()
    .then(async (router) => {
      if (!router || hold.detached) {
        closeSocketLane(hold.lane, "canceled");
        hold.pagePort.close();
        return undefined;
      }
      hold.router = router;
      const attached = await router.attachWorker({
        vfsPid: filesystem.pid,
        slotTable: filesystem.slotTable!,
        lane: hold.lane,
        port: hold.pagePort,
        ...(imageKey !== undefined ? { imageKey } : {}),
        ...(connect ? { connect } : {}),
      });
      if (hold.detached) {
        closeSocketLane(hold.lane, "canceled");
        await attached.detach();
        return undefined;
      }
      return attached;
    })
    .catch((error) => {
      closeSocketLane(hold.lane, hold.detached ? "canceled" : attachFailureReason(error));
      hold.pagePort.close();
      if (!hold.detached && !host.suspended()) host.report(error);
      return undefined;
    });
}

function detachSocketLane(
  host: SocketLaneBrokerHost,
  hold: SocketLaneHold | undefined,
  onSettled?: (hold: SocketLaneHold) => void,
): Promise<void> {
  if (!hold) return Promise.resolve();
  if (hold.detachPromise) return hold.detachPromise;
  hold.detached = true;
  const unregisterPark = hold.unregisterSignalPark;
  hold.unregisterSignalPark = undefined;
  unregisterPark?.();
  closeSocketLane(hold.lane, "canceled");
  if (!hold.postedToGuest) hold.guestPort.close();
  const pending = hold.attached;
  if (!pending) {
    hold.pagePort.close();
    hold.routerSettled = true;
    onSettled?.(hold);
    tryReleaseSocketLane(host, hold);
    hold.detachPromise = Promise.resolve();
    return hold.detachPromise;
  }
  hold.detachPromise = pending
    .then((attached) => attached?.detach())
    .catch(() => {})
    .finally(() => {
      hold.pagePort.close();
      hold.routerSettled = true;
      onSettled?.(hold);
      tryReleaseSocketLane(host, hold);
    });
  return hold.detachPromise;
}

/** Broker-side coordinator for per-worker 68 KiB socket lanes and their I13 witnesses. */
export class SocketLaneManager {
  private readonly holdsByImageKey = new Map<number, Set<SocketLaneHold>>();

  constructor(private readonly host: SocketLaneBrokerHost) {}

  prepare(
    options: WorkerLaunchOptions,
    transport: WorkerProcessTransport,
    filesystem: FilesystemIdentity,
  ): SocketLaneHold | undefined {
    return prepareSocketLane(this.host, options, transport, filesystem);
  }

  connectionOf(hold: SocketLaneHold | undefined): SocketLaneConnection | undefined {
    return hold?.connection;
  }

  closeGuestPort(hold: SocketLaneHold | undefined): void {
    hold?.guestPort.close();
  }

  ownerExtra(hold: SocketLaneHold | undefined) {
    return ownerSocketExtra(this.host, hold);
  }

  publish(
    hold: SocketLaneHold | undefined,
    failed: boolean,
    pid: number,
    filesystem: FilesystemIdentity,
    imageKey: number | undefined,
    connect: NetConnect | undefined,
    registerSignalPark?: (pid: number, park: Int32Array) => () => void,
  ): void {
    if (hold && !failed && imageKey !== undefined) {
      hold.imageKey = imageKey;
      let set = this.holdsByImageKey.get(imageKey);
      if (!set) {
        set = new Set();
        this.holdsByImageKey.set(imageKey, set);
      }
      set.add(hold);
    }
    publishSocketLane(
      this.host,
      hold,
      failed,
      pid,
      filesystem,
      imageKey,
      connect,
      registerSignalPark ?? this.host.registerSignalPark,
    );
  }

  detach(hold: SocketLaneHold | undefined): Promise<void> {
    return detachSocketLane(this.host, hold, (settled) => this.untrackHold(settled));
  }

  settleGuest(hold: SocketLaneHold | undefined, proven: boolean): void {
    settleSocketLaneGuest(this.host, hold, proven);
  }

  /**
   * Wait for any in-flight asynchronous socket-lane attachment for `imageKey` before fencing so a
   * Phase 1 fork transition can never overtake `router.attachWorker(...)` (I7).
   */
  async fenceForkContext(imageKey: number): Promise<void> {
    const router = await this.awaitAttachedRouter(imageKey);
    await router?.fenceForkContext(imageKey);
  }

  /** Wait for any in-flight socket-lane attachment for `imageKey`, then resume in `target` context. */
  async resumeForkContext(imageKey: number, target: SocketForkResumeTarget): Promise<void> {
    const router = await this.awaitAttachedRouter(imageKey);
    await router?.resumeForkContext(imageKey, target);
  }

  private async awaitAttachedRouter(imageKey: number): Promise<KernelSocketRouter | undefined> {
    const holds = this.holdsByImageKey.get(imageKey);
    let resolvedRouter = this.host.currentSocketRouter?.();
    if (!holds || holds.size === 0) return resolvedRouter;
    const pending: Promise<unknown>[] = [];
    for (const hold of Array.from(holds)) {
      if (hold.attached) pending.push(hold.attached);
    }
    if (pending.length > 0) await Promise.allSettled(pending);
    resolvedRouter ??= this.host.currentSocketRouter?.();
    if (resolvedRouter) return resolvedRouter;
    for (const hold of Array.from(holds)) {
      if (hold.router) return hold.router;
    }
    return undefined;
  }

  private untrackHold(hold: SocketLaneHold): void {
    if (hold.imageKey === undefined) return;
    const set = this.holdsByImageKey.get(hold.imageKey);
    if (!set) return;
    set.delete(hold);
    if (set.size === 0) this.holdsByImageKey.delete(hold.imageKey);
  }
}

function ownerSocketExtra(
  host: SocketLaneBrokerHost,
  hold: SocketLaneHold | undefined,
): { readonly parkLane: SharedArrayBuffer; readonly onSettled: () => void } | undefined {
  if (!hold) return undefined;
  return {
    parkLane: hold.lane,
    onSettled: () => settleSocketLaneOwner(host, hold),
  };
}

function publishSocketLane(
  host: SocketLaneBrokerHost,
  hold: SocketLaneHold | undefined,
  failed: boolean,
  pid: number,
  filesystem: FilesystemIdentity,
  imageKey: number | undefined,
  connect: NetConnect | undefined,
  registerSignalPark?: (pid: number, park: Int32Array) => () => void,
): void {
  if (!hold || failed) return;
  hold.postedToGuest = true;
  hold.unregisterSignalPark = registerSignalPark?.(pid, hold.park);
  attachSocketLane(host, hold, filesystem, imageKey, connect);
}

function settleSocketLaneOwner(host: SocketLaneBrokerHost, hold: SocketLaneHold): void {
  hold.ownerSettled = true;
  tryReleaseSocketLane(host, hold);
}

function settleSocketLaneGuest(
  host: SocketLaneBrokerHost,
  hold: SocketLaneHold | undefined,
  proven: boolean,
): void {
  if (!hold) return;
  hold.guestSettled = true;
  hold.guestProven = proven;
  tryReleaseSocketLane(host, hold);
}

function tryReleaseSocketLane(host: SocketLaneBrokerHost, hold: SocketLaneHold): void {
  if (hold.released) return;
  if (hold.postedToGuest && (!hold.guestSettled || !hold.guestProven)) return;
  if (hold.postedToOwner && !hold.ownerSettled) return;
  if (!hold.routerSettled) return;
  hold.released = true;
  host.reservations.release("control", hold.lane);
}
