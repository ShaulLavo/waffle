import type { MemberLease } from "../../group/state.js";
import { directoryProcesses } from "../../proc/directory.js";
import type { SpawnFinalizer } from "../../proc/supervisor/spawn-finalizer.js";
import {
  captureTerminalLifetime,
  type TerminalProcessLifetime,
} from "../../proc/terminal-lifetime.js";
import { workerProcessDirectoryId, type WorkerProcessTransport } from "../../proc/worker-client.js";
import type { VfsIdentity as FilesystemIdentity } from "../../vfs/runtime-bridge.js";
import type { ProcessController, ProcessFilesystem, RuntimeLaunch } from "./contracts.js";
import { filesystemIdentity } from "./descriptor-transport.js";
import type { NativeObservationOwner, NativeStopHandle } from "./native-consumers.js";

export function processLifetimeKey(transport: WorkerProcessTransport): string {
  return `${workerProcessDirectoryId(transport)}:${transport.slot}:${transport.pid}`;
}

export function findRuntimeProcessLifetime(
  roots: Iterable<WorkerProcessTransport>,
  pid: number,
): { key: string; terminal: TerminalProcessLifetime } | undefined {
  for (const root of roots) {
    const state = Array.from(directoryProcesses(root.directory)).find((entry) => entry.pid === pid);
    if (state) {
      return {
        key: `${workerProcessDirectoryId(root)}:${state.slot}:${pid}`,
        terminal: captureTerminalLifetime({ directory: root.directory, slot: state.slot, pid }),
      };
    }
  }
  return undefined;
}

export function getOrCreateLaunchState(
  states: WeakMap<object, RuntimeLaunch>,
  context: object,
): RuntimeLaunch {
  let launch = states.get(context);
  if (!launch) {
    launch = { active: false };
    states.set(context, launch);
  }
  return launch;
}

export function createControllerRevocation(
  filesystem: ProcessFilesystem,
  controller: ProcessController,
): () => void {
  let revoked = false;
  return () => {
    if (revoked) return;
    revoked = true;
    if (controller.filesystem) filesystem.revoke(controller.filesystem);
    controller.revoke?.();
  };
}

export function retireDisposedControllersMap(
  controllers: ReadonlyMap<number, ProcessController>,
  failed: ReadonlySet<ProcessController>,
  retainedRoots: ReadonlySet<number>,
  skip: (pid: number) => boolean,
  errors: unknown[],
): void {
  for (const [pid, controller] of controllers) {
    if (failed.has(controller) || retainedRoots.has(pid) || skip(pid)) continue;
    try {
      controller.retired?.();
    } catch (error) {
      errors.push(error);
    }
  }
}

export function revokeRootProcess(
  entries: Iterable<readonly [number, WorkerProcessTransport]>,
  pid: number,
  directoryId: string | undefined,
  onMatch: (rootPid: number) => void,
): void {
  for (const [rootPid, transport] of entries) {
    if (directoryId !== undefined && workerProcessDirectoryId(transport) !== directoryId) continue;
    for (const state of directoryProcesses(transport.directory)) {
      if (state.pid === pid) {
        onMatch(rootPid);
        return;
      }
    }
  }
}

export function collectPendingFences(
  tablePids: Iterable<number>,
  controllerPids: Iterable<number>,
  statePids: Iterable<number>,
): Set<number> {
  return new Set(Array.from(tablePids).concat(Array.from(controllerPids), Array.from(statePids)));
}

export async function stopObservationOwners(
  owners: Iterable<NativeObservationOwner>,
  errors: unknown[],
): Promise<void> {
  for (const owner of Array.from(owners)) {
    const failures = await owner.stopAll();
    for (const failure of failures) if (!errors.includes(failure)) errors.push(failure);
  }
}

export async function settleNoWorkerFinalizers(
  tracked: Set<SpawnFinalizer>,
  errors: unknown[],
): Promise<void> {
  const finalizers = Array.from(tracked);
  tracked.clear();
  for (const result of await Promise.allSettled(finalizers.map((finalizer) => finalizer.done))) {
    if (result.status === "rejected" && !errors.includes(result.reason)) errors.push(result.reason);
  }
}

export function clearDisposedMaps(maps: readonly ({ clear(): void } | undefined)[]): void {
  for (const map of maps) map?.clear();
}

export function closeDisposedObservationOwners(owners: Iterable<NativeObservationOwner>): void {
  for (const owner of owners) {
    if (owner.deferred) owner.abandon();
    else owner.close();
  }
}

export async function collectSettledStopErrors(
  stops: readonly Promise<void>[],
  errors: unknown[],
): Promise<void> {
  for (const result of await Promise.allSettled(stops)) {
    if (result.status === "rejected") errors.push(result.reason);
  }
}

export async function finalizeDisposedStops(
  pids: Iterable<number>,
  finalize: (pid: number) => Promise<void>,
  errors: unknown[],
): Promise<void> {
  for (const pid of Array.from(pids)) {
    try {
      await finalize(pid);
    } catch (error) {
      if (!errors.includes(error)) errors.push(error);
    }
  }
}

export async function quiesceUnstartedTransport(
  transport: WorkerProcessTransport,
  acquired: boolean,
  filesystemOwner: ProcessFilesystem,
  quiesceProcess: (pid: number) => void | Promise<void>,
  collectProcess: (pid: number, directoryId: string) => void,
): Promise<void> {
  let filesystem: FilesystemIdentity | undefined;
  try {
    filesystem = filesystemIdentity(transport);
  } catch (error) {
    // Invalid metadata proves nothing about an acquired consumer, but foreign PID
    // aliases never inherit a local lifetime's physical cleanup obligations.
    if (acquired) throw error;
  }
  const pending: Promise<void>[] = [];
  if (filesystem) {
    filesystemOwner.revoke(filesystem);
    pending.push(filesystemOwner.quiesce(filesystem));
  }
  if (acquired) pending.push(Promise.resolve(quiesceProcess(transport.pid)));
  await Promise.all(pending);
  collectProcess(transport.pid, workerProcessDirectoryId(transport));
}

export function stopDisposalControllerRecord(options: {
  readonly controller: ProcessController;
  readonly failed: Set<ProcessController>;
  readonly stopping?: { readonly pending: Promise<void>; readonly controllerStop: boolean };
  readonly nativeStop?: NativeStopHandle;
  readonly capturedStop?: () => void | Promise<void>;
  readonly ownsConsumer: boolean;
  readonly terminal?: TerminalProcessLifetime;
  readonly settleRoot: (group: MemberLease) => void;
  readonly rootStopped: () => void;
  readonly allocationFailed: (error: unknown) => void;
}): Promise<void> {
  const { controller, failed, stopping, nativeStop, capturedStop, ownsConsumer, terminal } =
    options;
  const pending = stopping?.controllerStop
    ? stopping.pending
    : Promise.resolve().then(() => capturedStop?.());
  const group = ownsConsumer ? nativeStop?.membership() : undefined;
  return pending
    .then(() => {
      terminal?.stopped();
      if (group) options.settleRoot(group);
      if (ownsConsumer) options.rootStopped();
    })
    .catch((error) => {
      group?.failed();
      if (ownsConsumer) options.allocationFailed(error);
      failed.add(controller);
      throw error;
    });
}
