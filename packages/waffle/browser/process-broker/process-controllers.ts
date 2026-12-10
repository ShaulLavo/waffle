import {
  clearBrokerRootMaps,
  createControllerRevocation,
  deletePidFromMaps,
  retireBrokerChildController,
  retireDisposedControllersMap,
  revokeAllControllers,
  stopDisposalControllerRecord,
  stopManagedController,
  takeControllerBindings,
} from "./broker-helpers.js";
import { FIRST_IMAGE_GENERATION } from "../../proc/types.js";
import type { BrowserProcessBrokerOptions, ProcessController } from "./contracts.js";
import type { GroupMembership } from "./group-membership.js";
import type { ImageControllerBindings } from "./image-records.js";
import { NativeReturnFollowers, type NativeStopHandle } from "./native-consumers.js";
import type { ProcessImages } from "./process-images.js";
import type { RootDirectories } from "./root-directories.js";

/** A controller's pending physical stop, and whether the controller itself started it. */
export interface ControllerStopping {
  pending: Promise<void>;
  controllerStop: boolean;
}

/** What disposal reads of a stop in flight: only the promise it joins. */
export interface ControllerStoppingView {
  readonly pending: Promise<void>;
}

interface ProcessControllerHooks {
  readonly suspended: () => boolean;
  readonly quiesce: (pid: number) => void | Promise<void>;
  readonly releaseAcquired: (pid: number) => void;
  readonly observed: (pid: number) => boolean;
  readonly closeObservation: (pid: number) => void;
  readonly nativeLaunchReturned: (pid: number) => boolean;
  readonly captureConsumerStop: (
    pid: number,
    stop: () => void | Promise<void>,
    onReturned?: () => void,
  ) => NativeStopHandle;
  readonly launching: (pid: number) => boolean;
  /** The broker's public notification, which a host-supplied broker may override. */
  readonly rootStopped: (pid: number) => void;
  readonly forgetLaunch: (pid: number) => void;
  readonly report: (error: unknown) => void;
}

/**
 * Explicit adapter controllers for page-launched roots and children that have no worker image.
 * A worker image takes its controller's bindings when it acquires the pid; until then this
 * owner keeps the controller, its captured stop and revocation, and its native consumer.
 */
export class ProcessControllers {
  private readonly registered = new Map<number, ProcessController>();
  private readonly retainedRootStops = new Map<number, ProcessController>();
  private readonly stopping = new Map<number, ControllerStopping>();
  private readonly revokedControllers = new Set<number>();
  private readonly quiescedControllers = new Set<number>();
  private readonly capturedControllerRevocations = new Map<number, () => void>();
  private readonly capturedControllerStops = new Map<number, () => void | Promise<void>>();
  private readonly controllerNativeReturns = new Map<number, NativeReturnFollowers>();
  private readonly controllerNativeStops = new Map<number, NativeStopHandle>();

  constructor(
    private readonly options: Pick<BrowserProcessBrokerOptions, "filesystem" | "table">,
    private readonly owners: {
      readonly images: ProcessImages;
      readonly rootDirectories: RootDirectories;
      readonly membership: GroupMembership;
      readonly fences: Map<number, Promise<void>>;
    },
    private readonly hooks: ProcessControllerHooks,
  ) {}

  /** Record `controller` for `pid` and return its captured revocation. */
  register(pid: number, controller: ProcessController): () => void {
    const stop = controller.stop;
    const capturedStop = stop
      ? () => Reflect.apply(stop, controller, []) as void | Promise<void>
      : undefined;
    const revoke = this.revocation(controller);
    if (!this.owners.images.registerController(pid, controller, revoke, capturedStop)) {
      if (capturedStop) this.capturedControllerStops.set(pid, capturedStop);
      this.registered.set(pid, controller);
      this.capturedControllerRevocations.set(pid, revoke);
    }
    this.captureStop(pid);
    return revoke;
  }

  captureStop(pid: number): void {
    const stop = this.capturedStop(pid);
    if (
      (this.options.table.get(pid)?.image.generation ?? FIRST_IMAGE_GENERATION) >
        FIRST_IMAGE_GENERATION &&
      this.hooks.nativeLaunchReturned(pid)
    )
      return;
    if (!stop || !this.hooks.observed(pid) || this.nativeStop(pid)) return;
    const image = this.owners.images.has(pid);
    const returned = new NativeReturnFollowers();
    const captured = this.hooks.captureConsumerStop(pid, stop, () => {
      if (!image) {
        this.controllerNativeStops.delete(pid);
        this.capturedControllerStops.delete(pid);
        this.controllerNativeReturns.delete(pid);
      }
      this.retainedRootStops.delete(pid);
      returned.returned();
      this.hooks.rootStopped(pid);
    });
    if (image) this.owners.images.bindControllerStop(pid, returned, captured);
    else {
      this.controllerNativeReturns.set(pid, returned);
      this.controllerNativeStops.set(pid, captured);
      this.owners.membership.bindRoot(pid, captured);
    }
  }

  /** A successful external native return acknowledges only this root's controller consumer. */
  acknowledgeRootStop(pid: number): void {
    const stop = this.nativeStop(pid);
    if (stop) {
      stop.acknowledgeReturn();
      return;
    }
    this.owners.rootDirectories.allocationStopped(pid);
  }

  get(pid: number): ProcessController | undefined {
    return this.owners.images.controller(pid) ?? this.registered.get(pid);
  }

  capturedStop(pid: number): (() => void | Promise<void>) | undefined {
    return this.owners.images.capturedControllerStop(pid) ?? this.capturedControllerStops.get(pid);
  }

  nativeStop(pid: number): NativeStopHandle | undefined {
    return this.owners.images.controllerNativeStop(pid) ?? this.controllerNativeStops.get(pid);
  }

  nativeReturn(pid: number): NativeReturnFollowers | undefined {
    return this.owners.images.controllerNativeReturn(pid) ?? this.controllerNativeReturns.get(pid);
  }

  /** The records disposal stops and retires, read in insertion order. */
  disposalRecords(): {
    readonly controllers: ReadonlyMap<number, ProcessController>;
    readonly retainedRootStops: ReadonlyMap<number, ProcessController>;
    readonly stopping: ReadonlyMap<number, ControllerStoppingView>;
  } {
    return {
      controllers: this.registered,
      retainedRootStops: this.retainedRootStops,
      stopping: this.stopping,
    };
  }

  /** An external launcher's physical handle is stopping; disposal joins it, not the controller. */
  trackExternalStop(pid: number, stopping: Promise<void>): void {
    this.stopping.set(pid, { pending: stopping, controllerStop: false });
  }

  clearStop(pid: number): void {
    this.stopping.delete(pid);
  }

  pids(): IterableIterator<number> {
    return this.registered.keys();
  }

  quiesced(pid: number): boolean {
    return this.quiescedControllers.has(pid);
  }

  markQuiesced(pid: number): void {
    this.quiescedControllers.add(pid);
  }

  /** A retired root's controller keeps its captured stop until disposal settles it. */
  clearRoot(pid: number, controller: ProcessController | undefined): void {
    clearBrokerRootMaps(pid, controller, {
      controllers: this.registered,
      capturedControllerStops: this.capturedControllerStops,
      retainedRootStops: this.retainedRootStops,
      capturedControllerRevocations: this.capturedControllerRevocations,
      quiescedControllers: this.quiescedControllers,
      revokedControllers: this.revokedControllers,
      fences: this.owners.fences,
    });
  }

  /** The observation owner released `pid`: its native consumer bindings go with it. */
  releaseObservation(pid: number): void {
    deletePidFromMaps(pid, [
      this.controllerNativeStops,
      this.capturedControllerStops,
      this.controllerNativeReturns,
      this.retainedRootStops,
    ]);
  }

  revoke(pid: number): void {
    const controller = this.get(pid);
    if (this.owners.images.revokeController(pid)) return;
    const captured = this.capturedControllerRevocations.get(pid);
    if (captured) {
      captured();
      return;
    }
    if (!controller || this.revokedControllers.has(pid)) return;
    this.revokedControllers.add(pid);
    if (controller.filesystem) this.options.filesystem.revoke(controller.filesystem);
    controller.revoke?.();
  }

  revokeAll(): void {
    revokeAllControllers(this.registered.keys(), (pid) => this.revoke(pid), this.hooks.report);
  }

  wakeAll(): void {
    revokeAllControllers(
      this.registered.keys(),
      (pid) => this.registered.get(pid)?.wake?.(),
      this.hooks.report,
    );
  }

  /** A worker image acquiring `pid` takes every binding its controller accumulated. */
  takeForImage(pid: number): ImageControllerBindings {
    const bindings = takeControllerBindings(pid, {
      controllers: this.registered,
      quiescedControllers: this.quiescedControllers,
      revokedControllers: this.revokedControllers,
      capturedControllerRevocations: this.capturedControllerRevocations,
      capturedControllerStops: this.capturedControllerStops,
      controllerNativeStops: this.controllerNativeStops,
      controllerNativeReturns: this.controllerNativeReturns,
      fences: this.owners.fences,
      controllerStops: this.stopping,
    });
    this.hooks.forgetLaunch(pid);
    return bindings;
  }

  forgetForImage(pid: number): void {
    deletePidFromMaps(pid, [
      this.registered,
      this.capturedControllerStops,
      this.controllerNativeStops,
      this.controllerNativeReturns,
      this.owners.fences,
    ]);
  }

  retireChild(pid: number, child?: { readonly controller?: ProcessController }): void {
    if (this.owners.rootDirectories.hasRoot(pid) || (!child && this.hooks.suspended())) return;
    retireBrokerChildController(
      pid,
      child,
      {
        controllers: this.registered,
        capturedControllerRevocations: this.capturedControllerRevocations,
        quiescedControllers: this.quiescedControllers,
        revokedControllers: this.revokedControllers,
        fences: this.owners.fences,
      },
      () => this.hooks.releaseAcquired(pid),
      this.hooks.report,
    );
  }

  stop(pid: number, force = false): Promise<void> | undefined {
    if ((!force && this.hooks.suspended()) || this.owners.rootDirectories.reserved(pid)) return;
    const pending = this.stopping.get(pid);
    if (pending) return pending.pending;
    const controller = this.get(pid);
    if (!controller) return;
    const stopping = stopManagedController({
      pid,
      controller,
      nativeStop: this.nativeStop(pid),
      capturedStop: this.capturedStop(pid),
      quiesce: () => this.hooks.quiesce(pid),
      settleRoot: (group) => this.owners.membership.settleRoot(pid, group),
      deleteStopping: () => this.stopping.delete(pid),
      retireChild: () => this.retireChild(pid),
    });
    this.stopping.set(pid, { pending: stopping, controllerStop: true });
    return stopping;
  }

  stopForDisposal(
    pid: number,
    controller: ProcessController,
    failed: Set<ProcessController>,
  ): Promise<void> {
    this.hooks.closeObservation(pid);
    const nativeStop = this.nativeStop(pid);
    const capturedStop = nativeStop?.terminate ?? this.capturedStop(pid);
    const ownsConsumer = Boolean(
      capturedStop && !this.hooks.launching(pid) && !this.owners.images.has(pid),
    );
    return stopDisposalControllerRecord({
      controller,
      failed,
      stopping: this.stopping.get(pid),
      nativeStop,
      capturedStop,
      ownsConsumer,
      settleRoot: (group) => this.owners.membership.settleRoot(pid, group),
      rootStopped: () => this.hooks.rootStopped(pid),
      allocationFailed: (error) => this.owners.rootDirectories.allocationFailed(pid, error),
    });
  }

  retireDisposed(failed: ReadonlySet<ProcessController>, errors: unknown[]): void {
    retireDisposedControllersMap(
      this.registered,
      failed,
      new Set(this.owners.images.rootPids()),
      (pid) => this.owners.images.has(pid) || this.hooks.launching(pid) || this.stopping.has(pid),
      errors,
    );
  }

  clear(): void {
    for (const map of [
      this.registered,
      this.capturedControllerRevocations,
      this.retainedRootStops,
      this.controllerNativeStops,
      this.capturedControllerStops,
      this.controllerNativeReturns,
      this.quiescedControllers,
      this.revokedControllers,
      this.stopping,
    ])
      map.clear();
  }

  private revocation(controller: ProcessController): () => void {
    return createControllerRevocation(this.options.filesystem, controller);
  }
}
