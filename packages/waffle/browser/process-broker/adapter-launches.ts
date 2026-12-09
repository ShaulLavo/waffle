import { ProcessAdmissionStage } from "../../proc/admission.js";
import type { ProcessObservationSource } from "../../proc/observation.js";
import { readOutcome } from "../../proc/outcome.js";
import { ExecutionKind } from "../../proc/registry.js";
import {
  FIRST_IMAGE_GENERATION,
  type CommandProcessContext,
  type ProcessContext,
  type ProcessHandle,
} from "../../proc/types.js";
import type { WorkerProcessBroker } from "../../proc/worker-broker.js";
import { processStartRecord, startSnapshot, type ProcessStartState } from "../process-start.js";
import { getOrCreateLaunchState, wrapExternalLaunchHandle } from "./broker-helpers.js";
import type { CommandLaunch } from "./command-launch.js";
import type { CommandScopes } from "./command-scopes.js";
import type { BrowserProcessBrokerOptions, PendingLaunch, RuntimeLaunch } from "./contracts.js";
import type { GroupMembership } from "./group-membership.js";
import {
  nativeStopHandle,
  type NativeObservationOwner,
  type NativeReturnFollowers,
} from "./native-consumers.js";
import type { ProcessControllers } from "./process-controllers.js";
import type { ProcessImages } from "./process-images.js";
import type { SenderAdmission } from "./sender-admission.js";

/** What the broker, group membership and disposal read of a pending launch. */
export type PendingLaunchView = Readonly<
  Pick<PendingLaunch, "observation" | "acquiring" | "acquired" | "settled">
>;

interface AdapterLaunchHooks {
  readonly suspended: () => boolean;
  readonly acquireObservation: (transfer: ProcessObservationSource, execution?: boolean) => void;
  readonly observationOwner: (pid: number) => NativeObservationOwner | undefined;
  readonly nativeLaunchReturn: (pid: number) => (() => void) | undefined;
  readonly setNativeLaunchReturn: (pid: number, returned: () => void) => void;
  readonly releaseAcquired: (pid: number) => void;
  readonly report: (error: unknown) => void;
}

/**
 * The supervisor's launch adapter: chooses the command, host, controller or embedder
 * launcher for a process image and keeps that launch's cleanup authority until its handle
 * settles. Worker images record their own launches in ProcessImages.
 */
export class AdapterLaunches {
  private readonly pending = new Map<number, PendingLaunch>();
  private readonly active = new Set<number>();
  private readonly states = new WeakMap<object, RuntimeLaunch>();
  private readonly neverConstructed = new WeakMap<object, number>();

  constructor(
    private readonly options: Pick<BrowserProcessBrokerOptions, "launch">,
    private readonly owners: {
      readonly transport: WorkerProcessBroker;
      readonly commands: CommandScopes;
      readonly commandLaunch: CommandLaunch;
      readonly admission: SenderAdmission;
      readonly images: ProcessImages;
      readonly membership: GroupMembership;
      readonly controllers: ProcessControllers;
    },
    private readonly hooks: AdapterLaunchHooks,
  ) {}

  /** Launches still acquiring or settling their handle, read in insertion order. */
  get pendingLaunches(): ReadonlyMap<number, PendingLaunchView> {
    return this.pending;
  }

  isActive(pid: number): boolean {
    return this.active.has(pid);
  }

  forget(pid: number): void {
    this.active.delete(pid);
    this.pending.delete(pid);
  }

  state(context: object): RuntimeLaunch {
    return getOrCreateLaunchState(this.states, context);
  }

  markNeverConstructed(error: object, pid: number): void {
    this.neverConstructed.set(error, pid);
  }

  /** Snapshots for adapters still acquiring their worker image, appended to `states`. */
  startStates(states: ProcessStartState[]): readonly ProcessStartState[] {
    for (const launch of this.pending.values()) {
      if (!this.owners.images.observedStart(launch.start)) states.push(startSnapshot(launch.start));
    }
    return states;
  }

  clear(): void {
    this.active.clear();
    this.pending.clear();
  }

  launch(context: ProcessContext | CommandProcessContext): ProcessHandle | Promise<ProcessHandle> {
    const {
      transport: transports,
      commands,
      admission,
      images,
      membership,
      controllers,
    } = this.owners;
    if (this.hooks.suspended()) throw new Error("Process broker is disposed");
    const transport = transports.get(context.pid);
    const command = transport && commands.contains(transport);
    admission.traceProcess(context, ProcessAdmissionStage.LAUNCHING);
    // The observer may have disposed the broker. Refuse before taking launch authority,
    // since disposal waits on every launch registered after its suspension.
    if (this.hooks.suspended()) throw new Error("Process broker is disposed");
    if (command) commands.checkAdmission(transport);
    this.hooks.acquireObservation(context.observation, true);
    const observation = this.hooks.observationOwner(context.pid);
    const nativeReturned = this.hooks.nativeLaunchReturn(context.pid) ?? observation?.acquire();
    let controllerReturn: NativeReturnFollowers | undefined;
    const failedLaunch = (error: unknown) => {
      if (images.generation(context.pid) === context.generation) return;
      if (
        typeof error === "object" &&
        error !== null &&
        this.neverConstructed.get(error) === context.pid
      ) {
        if (context.generation === FIRST_IMAGE_GENERATION) nativeReturned?.();
      } else if (controllerReturn && nativeReturned) controllerReturn.follow(nativeReturned);
      else {
        images.forgetStop(context.pid);
        observation?.fail(error);
      }
    };
    const invokeLauncher = (): ProcessHandle | Promise<ProcessHandle> => {
      if ("command" in context) return this.owners.commandLaunch.launch(context);
      if (command || context.execution?.kind === ExecutionKind.HOST)
        return this.options.launch(context);
      const controller = controllers.get(context.pid);
      if (!controller?.launch) return this.options.launch(context);
      controllerReturn = controllers.nativeReturn(context.pid);
      const candidate = controller.launch(context);
      if (candidate !== undefined && candidate !== null) return candidate;
      controllerReturn = undefined;
      return this.options.launch(context);
    };
    if (nativeReturned) this.hooks.setNativeLaunchReturn(context.pid, nativeReturned);
    const launch = this.state(context);
    launch.active = true;
    this.active.add(context.pid);
    let acquireLaunch!: () => void, settleLaunch!: () => void;
    // A launcher may select an outcome synchronously before returning its handle.
    // Retain its cleanup authority before invoking any adapter code.
    const pendingLaunch = {
      observation: context.observation,
      start: processStartRecord(context),
      acquiring: true,
      acquired: new Promise<void>((resolve) => {
        acquireLaunch = resolve;
      }),
      settled: new Promise<void>((resolve) => {
        settleLaunch = resolve;
      }),
    };
    launch.pending = pendingLaunch;
    membership.pendingAcquisition(context.observation);
    this.pending.set(context.pid, pendingLaunch);
    const settled = () => {
      pendingLaunch.acquiring = false;
      membership.acquired(context.observation);
      launch.pending = undefined;
      if (this.pending.get(context.pid) === pendingLaunch) this.pending.delete(context.pid);
      this.hooks.releaseAcquired(context.pid);
      acquireLaunch();
      settleLaunch();
      membership.settleStopping();
    };
    let launched: ProcessHandle | Promise<ProcessHandle>;
    try {
      launched = invokeLauncher();
    } catch (error) {
      failedLaunch(error);
      launch.active = false;
      this.active.delete(context.pid);
      settled();
      throw error;
    }
    const track = (handle: ProcessHandle): ProcessHandle => {
      pendingLaunch.acquiring = false;
      membership.acquired(context.observation);
      // Worker acquisition already clears the previous image's stop. A late handle
      // must retain the stop started while its adapter acquisition was pending.
      admission.traceProcess(context, ProcessAdmissionStage.LAUNCHED);
      if (images.has(context.pid) || !controllers.get(context.pid)) {
        const adapter = images.acceptAdapter(context.pid, context.generation, handle);
        launch.active = false;
        this.active.delete(context.pid);
        settled();
        return images.has(context.pid)
          ? (adapter ?? handle)
          : membership.bindRoot(
              context.pid,
              nativeStopHandle(
                handle,
                nativeReturned,
                () => observation?.close(),
                (error) => observation?.fail(error),
              ),
            );
      }
      acquireLaunch();
      const ownedHandle = membership.bindRoot(
        context.pid,
        nativeStopHandle(
          handle,
          nativeReturned,
          () => observation?.close(),
          (error) => observation?.fail(error),
        ),
      );
      membership.settleStopping();
      // External launchers own their physical handle. Keep controller authority until
      // that handle's asynchronous cleanup settles, not merely its child-exit event.
      return wrapExternalLaunchHandle({
        pid: context.pid,
        ownedHandle,
        controllerStop: () => controllers.nativeStop(context.pid),
        onComplete: () => {
          launch.active = false;
          this.active.delete(context.pid);
          controllers.retireChild(context.pid);
        },
        onSettled: settled,
        trackStopping: (stopping) => controllers.trackExternalStop(context.pid, stopping),
        deleteStopping: () => controllers.clearStop(context.pid),
      });
    };
    if (!("then" in launched)) return track(launched);
    // Disposal owns late external handles too. Settlement follows physical cleanup,
    // not just promise resolution, so retirement cannot outrun a pending launcher.
    return Promise.resolve(launched).then(track, (error) => {
      failedLaunch(error);
      launch.active = false;
      this.active.delete(context.pid);
      settled();
      // A terminal outcome can win while this external launcher is still pending.
      if (readOutcome(context.outcome))
        void controllers.stop(context.pid)?.catch((error) => this.hooks.report(error));
      throw error;
    });
  }
}
