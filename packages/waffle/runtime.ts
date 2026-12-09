import {
  commandDisposals,
  commandDisposalSignal,
  commandOwners,
  trustedLaunchers,
  interpreterLaunchers,
  runtimeInterpreterLaunchers,
  type CommandOwner,
} from "./browser/command-owner.js";
import { InterruptProfile } from "./core/interrupt-profile.js";
import { programFsOwners } from "./programs/fs-owner.js";
import type { WorkerSource } from "./browser/worker/source.js";
import {
  createRuntimeTerminalShell,
  isRuntimeTerminal,
  lookupRuntimeTerminal,
  validateTerminalDimension,
  type OpenTerminalOptions,
  type RuntimeTerminal,
} from "./core/terminal-handle.js";
import { snapshotCommand } from "./proc/command-options.js";
import type { CommandResult, RunningCommand, SpawnCommandOptions } from "./proc/start-command.js";
import { preview1Workers, programLauncher } from "./programs/preview1.js";
import { ExecutableBindingStore } from "./proc/bindings.js";

export type { OpenTerminalOptions, RuntimeTerminal } from "./core/terminal-handle.js";
export type { WorkerSource } from "./browser/worker/source.js";
export type { CommandResult, RunningCommand, SpawnCommandOptions } from "./proc/start-command.js";
import { installSharedControlAllocator } from "./memory/control.js";
import { defaultSharedMemoryPlatform, validateDeclaration } from "./memory/platform.js";
import {
  bytes,
  pageSharedMemoryLedger,
  type SharedMemoryDeclaration,
  type RuntimeReservations,
} from "./memory/reservations.js";
import {
  ProgramCollection,
  type ProgramHost,
  type ProgramsOptions,
  type RuntimePrograms,
} from "./programs/collection.js";
import type { RuntimeDisplay } from "./browser/display/owner.js";
export type { RuntimeDisplay, DisplaySurface } from "./browser/display/owner.js";
type RuntimeDisplayOwner = ReturnType<
  (typeof import("./browser/display/owner.js"))["createDisplayOwner"]
>;

import type { RuntimeNetwork } from "./browser/net/runtime.js";
export type {
  RuntimeNetwork,
  RuntimeNetworkHelper,
  RuntimeNetworkPathScope,
} from "./browser/net/runtime.js";
export {
  RuntimeNetworkLookupError,
  type RuntimeNetworkLookupErrorCode,
  type RuntimeNetworkLookupOptions,
  type RuntimeNetworkLookupResult,
} from "./browser/net/address.js";

type RuntimeNetworkOwner = Awaited<
  ReturnType<(typeof import("./browser/net/runtime.js"))["createRuntimeNetwork"]>
>;

import {
  FilesystemStartupStopError,
  SharedFilesystem,
  SharedFilesystemStatus,
  type SharedFilesystemOptions,
} from "./browser/shared-fs.js";
import type {
  FilesystemRuntimeOptions,
  MountManager,
  RuntimeViewGrants,
} from "./vfs/public/types.js";
import type {
  BrowserProcessBroker,
  BrowserProcessBrokerOptions,
} from "./browser/process-broker.js";
export type { WorkerMemoryObservation } from "./browser/process-broker.js";
import type { OperationDiagnostics } from "./browser/operations/types.js";
export type {
  OperationDiagnostics,
  OperationImage,
  OperationPhase,
  OperationResult,
  OperationSummary,
} from "./browser/operations/types.js";
export type { ProcessStartState, ProcessStartStep } from "./browser/process-start.js";
export type { MemoryGroupLaunch, RootMemoryGroupMember } from "./browser/process-broker.js";
import type { MemoryGroupPolicyOptions } from "./group/state.js";
export type {
  MemoryGroupHandle,
  MemoryGroupPolicyOptions,
  MemoryGroupSnapshot,
} from "./group/state.js";
import {
  createProcessIdentity,
  snapshotHostIdentity,
  type RuntimeHostIdentity,
  type RuntimeProcessIdentity,
} from "./browser/process-context.js";
export type { RuntimeHostIdentity, RuntimeProcessIdentity } from "./browser/process-context.js";
import { ProcessIdentityAllocator } from "./proc/identity.js";
import type { HostCommand } from "./proc/command.js";
import type {
  RegisteredCommand,
  RegisteredExecutable,
  ExecutableRegistry,
  Executable,
  ScriptExecutable,
  AdapterExecution,
} from "./proc/registry.js";
import type { ProcessSupervisor } from "./proc/supervisor.js";
import { ProgramLoadKind, type ProcessContext, type ProcessHandle } from "./proc/types.js";
import type {
  RuntimeStartupObserver,
  RuntimeStartupStage,
  VfsDescriptor,
  VfsErrorCode,
  VfsIdentity as FilesystemIdentity,
} from "./vfs/runtime-bridge.js";
export type { RuntimeStartupStage, RuntimeStartupObserver, VfsDescriptor, VfsErrorCode };
export { FileSizeLimitError, getVfsDescriptor, VfsError } from "./vfs/runtime-bridge.js";
export type {
  SharedFilesystemOptions,
  SharedFilesystemState,
  SharedFilesystemStatus,
  SharedFilesystemStateObserver,
  StorageKind,
  RemoveCondition,
  StatOptions,
  PathStat,
} from "./browser/shared-fs.js";
import type { ProcessAdmissionEvent, ProcessAdmissionObserver } from "./proc/admission.js";
export type { ProcessAdmissionEvent, ProcessAdmissionObserver };

/** Adapter-only ownership of a synchronously accepted consumer before lazy process admission. */
export interface RuntimeConsumer {
  readonly filesystem: FilesystemIdentity;
  /** Select logical cancellation without physically stopping the consumer. */
  revoke(): void;
  /** Physical cleanup; the runtime invokes this only after successful filesystem fences. */
  stop(): void | Promise<void>;
}

/** Filesystem authority is borrowed. Only the page runtime can close its service. */
export type RuntimeFilesystem = Omit<
  SharedFilesystem,
  | "host"
  | "rootIdentity"
  | "dispose"
  | "attachSocketScope"
  | "socketKernelBridge"
  | "onWatchWake"
  | "onOwnerLost"
  | "pidForLane"
  | "connectObserved"
  | "connectSibling"
  | "stageSuccessor"
  | "initProcessCwd"
  | "setTtyTable"
  | "stopped"
  | "kernelStopFailure"
  | "attachSpawned"
  | "exitSpawned"
  | "openSpawnLane"
  | "fenceSpawnLane"
  | "releaseSpawnLane"
  | "releaseLanes"
  | "reapProcess"
  | "createPrivateIdentity"
  | "exposeProcess"
  | "abandon"
  | "handOutLanes"
  | "detachSibling"
  | "beginShutdown"
  | "beginRuntimeDispose"
  | "cancelUnsentStartup"
  | "retire"
  | "boundedByKernelExit"
  | "drainForDisposal"
  | "stopWatches"
  | "mounts"
  | "createViewPort"
  | "activeExecutableLeaseCount"
  | "setHostWriteObserver"
  | "inFlightHostWrite"
  | "acquireExecutableLease"
  | "readExecutableLease"
  | "releaseExecutableLease"
  | "probeExecutable"
  | "statFileIdentity"
  | "writeFileExclusiveReceipt"
  | "matchFileContent"
  | "replaceFileIfMatches"
  | "removeFileIfMatches"
>;
export type RuntimeSupervisor = Omit<
  ProcessSupervisor,
  | "dispose"
  | "registerOwnedJobCleanup"
  | "registerProcessQuiescence"
  | "onJobRetirement"
  | "jobRetired"
  | "retireFencedProcesses"
  | "rootConsumersRetired"
  | "stageReplacement"
  | "beginReplacement"
  | "acknowledgeReplacement"
  | "admitPresetRecord"
  | "finalizePresetRecord"
  | "completeDisposedNoWorkerRetirement"
  | "hasPendingRetirement"
>;
export type ProcessService = Omit<
  BrowserProcessBroker,
  | "dispose"
  | "suspend"
  | "ownerStopFailure"
  | "quiesce"
  | "ready"
  | "retainRootGraphics"
  | "operationDiagnostics"
  | "prepareOperationDiagnostics"
  | "adoptCommandRoot"
  | "commandSpawn"
  | "retireCommandRoot"
  | "commandRootFailed"
  | "exposeCommandRoots"
  | "commandPipeHost"
  | "checkCommandCleanup"
  | "checkCommandJobCleanup"
  | "stopCommandRoot"
  | "stopCommandJob"
  | "hostTtyOpen"
  | "hostTtyWrite"
  | "hostTtyRead"
  | "hostTtyReadCancel"
  | "hostTtyResize"
  | "hostTtyClose"
  | "processFault"
  | "processFaultSettled"
  | "unendedMemoryGroups"
> & {
  ready(): Promise<RuntimeSupervisor>;
};
export type RuntimeProcessContext = ProcessContext & {
  readonly identity: RuntimeProcessIdentity;
};
export type GuestLauncher = (
  context: RuntimeProcessContext,
  service: ProcessService,
) => ProcessHandle | Promise<ProcessHandle>;
/** A trusted owner promises this image runs only host work. Ordinary children are allowed.
 * Global host JavaScript remains trusted; this is not a sandbox for the registering owner. */
export type HostProcessService = Omit<ProcessService, "takeWorker">;
export type HostLauncher = (
  context: RuntimeProcessContext,
  service: HostProcessService,
) => ProcessHandle | Promise<ProcessHandle>;
export type ProgramLoadState =
  | {
      readonly kind:
        | typeof ProgramLoadKind.REGISTERED
        | typeof ProgramLoadKind.PREPARING
        | typeof ProgramLoadKind.LOADED;
    }
  | { readonly kind: typeof ProgramLoadKind.ERROR; readonly error: unknown };
export type ProgramDefinition = {
  readonly onLoad?: (state: ProgramLoadState) => void;
} & (
  | {
      readonly adapter: string;
      readonly command?: never;
      readonly source: Uint8Array | (() => Uint8Array | Promise<Uint8Array>);
      readonly module?: never;
      readonly cooperative?: never;
      readonly script?: never;
    }
  | {
      readonly adapter: string;
      readonly command?: never;
      readonly module:
        | WebAssembly.Module
        | (() => WebAssembly.Module | Promise<WebAssembly.Module>);
      readonly cooperative: true;
      readonly source?: never;
      readonly script?: never;
    }
  | {
      readonly adapter: string;
      readonly command?: never;
      readonly script: { readonly interpreter: string; readonly prepare: () => Promise<void> };
      readonly source?: never;
      readonly module?: never;
      readonly cooperative?: never;
    }
  | {
      readonly command: RegisteredCommand;
      readonly adapter?: never;
      readonly source?: never;
      readonly module?: never;
      readonly cooperative?: never;
      readonly script?: never;
    }
);
/**
 * Spec §12 `mounts`, `filesystemBudget` and `workspaceOwnership` configure the filesystem
 * directly and take precedence over the same `filesystem` options.
 */
export interface RuntimeOptions extends FilesystemRuntimeOptions {
  /** An issued `declareSharedMemoryPlatform` result. Omission selects the unbounded default. */
  readonly sharedMemory?: SharedMemoryDeclaration;
  readonly programs?: ProgramsOptions;
  /** Explicit runtime host identity. Omission leaves host identity unsupported. */
  hostIdentity?: RuntimeHostIdentity;
  filesystem?: Omit<SharedFilesystemOptions, "worker">;
  readonly workers?: {
    /**
     * The VFS kernel Worker. An embedder's own receives each spawned or exec'd process's
     * filesystem lane and each lane the page connects; those keep their charges until their
     * receipts. A lane never posted to it, such as a command root's or the lane of a successor
     * whose descriptor clone was refused, still returns, as do command roots' process directories
     * and pipe registries. See docs/shared-memory.md.
     */
    readonly fs?: WorkerSource;
    readonly preview1?: WorkerSource;
    readonly notification?: WorkerSource;
    readonly processOwner?: WorkerSource;
    readonly gpu?: WorkerSource;
  };
  /** Inject a host, not a second runtime. The factory receives this runtime's exact owners. */
  processHost?: (
    options: BrowserProcessBrokerOptions,
  ) => BrowserProcessBroker | Promise<BrowserProcessBroker>;
  /** Optional admission metadata; retain a bounded history in the consumer if needed.
   * Observers must not reenter process control. Throws and rejected async returns are ignored. */
  onProcessAdmission?: ProcessAdmissionObserver;
  /** Capture bounded post-entry operation observations for eligible Preview 1 commands. */
  readonly observeOperations?: boolean;
  /** Optional filesystem startup milestones, never awaited. See docs/runtime-startup.md. */
  onStartupStage?: RuntimeStartupObserver;
  /** Memory group limits: members, parallelism, page budget. See docs/memory-groups.md. */
  memoryGroups?: MemoryGroupPolicyOptions;
}
export interface Runtime {
  readonly sharedMemory: Pick<RuntimeReservations, "snapshot" | "check">;
  readonly programs: RuntimePrograms;
  readonly hostIdentity: RuntimeHostIdentity | null;
  readonly filesystem: RuntimeFilesystem;
  /** The kernel namespace's mount table (Spec §12). */
  readonly mounts: MountManager;
  /** Issue a scoped RuntimeView port for owner-issued grants; see `connectRuntimeView`. */
  createViewPort(grants: RuntimeViewGrants): MessagePort;
  /** Shared before process activation so synchronous worker stubs can reserve identities. */
  readonly identities: ProcessIdentityAllocator;
  readonly disposed: boolean;
  /** Open a host-held PTY master for interactive command sessions. */
  openTerminal(options?: OpenTerminalOptions): RuntimeTerminal;
  spawn(
    executable: string,
    args?: readonly string[],
    options?: SpawnCommandOptions,
  ): RunningCommand;
  run(
    executable: string,
    args?: readonly string[],
    options?: SpawnCommandOptions,
  ): Promise<CommandResult>;
  /** Registers cleanup after owned processes stop. The returned function unregisters it. */
  onDispose(cleanup: () => void | Promise<void>): () => void;
  /** Register an absolute canonical path; the caller creates its regular file before spawn.
   * Paths registered with the same source loader function share one compiled module.
   * Releasing the lease removes only this registration, never files or running processes. */
  registerProgram(name: string, program: ProgramDefinition): () => void;
  /** Releasing the lease removes only this registration, never running processes. */
  registerAdapter(name: string, launch: GuestLauncher): () => void;
  /** Capture a host-only launcher. Its image cannot acquire a guest Worker or group. */
  registerHostAdapter(name: string, launch: HostLauncher): () => void;
  /** Adapter plumbing, not an application/shell API. Release only after another owner accepts
   * the consumer synchronously, or its physical cleanup is proven complete. */
  retainConsumer(consumer: RuntimeConsumer): () => void;
  /** Lazy runtime-owned localhost services, independent of process activation. */
  network(): Promise<RuntimeNetwork>;
  /** Lazy display ownership. Does not activate processes or start a GPU service. */
  display(): Promise<RuntimeDisplay>;
  processes(): Promise<ProcessService>;
  /** Pull a scalar snapshot without activating process services. */
  operationDiagnostics(): OperationDiagnostics;
  dispose(): Promise<void>;
}

const ownerKey = Symbol.for("waffle.runtime.owner");
const owners = globalThis as typeof globalThis & { [ownerKey]?: object };
const CapabilityKind = {
  method: "method",
  async: "async",
  readonly: "readonly",
  callback: "callback",
} as const;
type CapabilityKind = (typeof CapabilityKind)[keyof typeof CapabilityKind];
// Positive, exhaustive projections: a new public owner member requires an explicit capability
// decision here. TypeScript-private owner fields and future implementation details never leak.
const filesystemCapabilities = {
  directoryHandle: CapabilityKind.async,
  createIdentity: CapabilityKind.method,
  fork: CapabilityKind.method,
  connect: CapabilityKind.method,
  revoke: CapabilityKind.method,
  reap: CapabilityKind.method,
  quiesce: CapabilityKind.async,
  drain: CapabilityKind.async,
  flush: CapabilityKind.async,
  resolvePath: CapabilityKind.async,
  stat: CapabilityKind.async,
  watch: CapabilityKind.method,
  lookup: CapabilityKind.async,
  readFile: CapabilityKind.async,
  readText: CapabilityKind.async,
  ready: CapabilityKind.async,
  listFiles: CapabilityKind.async,
  mkdirp: CapabilityKind.async,
  writeFile: CapabilityKind.async,
  writeFileDurable: CapabilityKind.async,
  chmod: CapabilityKind.async,
  remove: CapabilityKind.async,
  move: CapabilityKind.async,
  root: CapabilityKind.async,
  sync: CapabilityKind.async,
  reconcile: CapabilityKind.async,
  state: CapabilityKind.readonly,
  machineId: CapabilityKind.readonly,
  vfs: CapabilityKind.readonly,
  ownershipLost: CapabilityKind.readonly,
  onOwnershipLost: CapabilityKind.callback,
  onStateChange: CapabilityKind.callback,
} satisfies Record<keyof RuntimeFilesystem, CapabilityKind>;
const processCapabilities = {
  ready: CapabilityKind.async,
  registerController: CapabilityKind.method,
  reserveRoot: CapabilityKind.method,
  retainRoot: CapabilityKind.method,
  adoptRoot: CapabilityKind.async,
  adoptRuntimeRoot: CapabilityKind.async,
  processOwner: CapabilityKind.method,
  admitted: CapabilityKind.async,
  revokeRuntimeProcess: CapabilityKind.method,
  runtimeMessage: CapabilityKind.async,
  rejectRuntimeMessage: CapabilityKind.method,
  transportFor: CapabilityKind.method,
  releaseLegacyJob: CapabilityKind.method,
  launchWorker: CapabilityKind.method,
  networkPathScope: CapabilityKind.method,
  outputDrained: CapabilityKind.method,
  workerMemory: CapabilityKind.method,
  startStates: CapabilityKind.method,
  memoryGroupOf: CapabilityKind.method,
  memoryGroups: CapabilityKind.method,
  admitRootMemoryGroup: CapabilityKind.method,
  takeWorker: CapabilityKind.method,
  rootControlGrant: CapabilityKind.method,
  rootControlAllocated: CapabilityKind.method,
  rootStopped: CapabilityKind.method,
  rootObservation: CapabilityKind.method,
  captureRootStop: CapabilityKind.method,
  isIdleWorker: CapabilityKind.method,
  kill: CapabilityKind.async,
  killJob: CapabilityKind.async,
  rootExit: CapabilityKind.async,
} satisfies Record<keyof ProcessService, CapabilityKind>;
const { takeWorker: workerCapability, ...hostProcessCapabilities } = processCapabilities;
void workerCapability;
const supervisorCapabilities = {
  table: CapabilityKind.readonly,
  get: CapabilityKind.method,
  job: CapabilityKind.method,
  jobOf: CapabilityKind.method,
  cwd: CapabilityKind.method,
  canSignal: CapabilityKind.method,
  canProbe: CapabilityKind.method,
  canSignalJob: CapabilityKind.method,
  canProbeJob: CapabilityKind.method,
  canSignalProcess: CapabilityKind.method,
  canWaitJob: CapabilityKind.method,
  execAccess: CapabilityKind.async,
  execAccessSync: CapabilityKind.method,
  registerJobReadiness: CapabilityKind.method,
  jobCleanupReady: CapabilityKind.method,
  registerJobReapClaim: CapabilityKind.method,
  registerChildAccess: CapabilityKind.method,
  onJobReap: CapabilityKind.method,
  jobEmpty: CapabilityKind.method,
  registerJobWake: CapabilityKind.method,
  registerJobCleanupWake: CapabilityKind.method,
  createRoot: CapabilityKind.method,
  reserveSpawn: CapabilityKind.method,
  reserveAdmittedSpawn: CapabilityKind.method,
  spawn: CapabilityKind.method,
  start: CapabilityKind.async,
  started: CapabilityKind.method,
  startStatus: CapabilityKind.method,
  spawnDiagnostic: CapabilityKind.method,
  registerChildStartWake: CapabilityKind.method,
  failStart: CapabilityKind.method,
  exit: CapabilityKind.method,
  kill: CapabilityKind.method,
  observeSignal: CapabilityKind.method,
  defaultSignal: CapabilityKind.method,
  killJob: CapabilityKind.method,
  wait: CapabilityKind.method,
  waitid: CapabilityKind.method,
  releaseStartStatus: CapabilityKind.method,
  registerWaitWake: CapabilityKind.method,
  childExited: CapabilityKind.method,
  childStopped: CapabilityKind.method,
  childContinued: CapabilityKind.method,
  waitJob: CapabilityKind.method,
  reapJob: CapabilityKind.method,
  reconcileCollectedJob: CapabilityKind.method,
  waitForExit: CapabilityKind.async,
  reap: CapabilityKind.method,
  onChildExit: CapabilityKind.method,
  onProcessQuiescent: CapabilityKind.method,
  registerRevocation: CapabilityKind.method,
  registerCurrentImageRevocation: CapabilityKind.method,
} satisfies Record<keyof RuntimeSupervisor, CapabilityKind>;

/** Fresh capabilities, never an owner-backed Proxy. Even descriptors and prototype inspection
 * expose only wrappers/getters; the owner is reachable solely through their private closures.
 */
function borrow<T extends object>(
  owner: T,
  capabilities: Record<keyof T, CapabilityKind>,
  assertLive: () => void,
  overrides = new Map<PropertyKey, unknown>(),
): T {
  const projection = Object.create(null) as T;
  for (const [key, kind] of Object.entries(capabilities)) {
    if (kind === CapabilityKind.readonly) {
      Object.defineProperty(projection, key, {
        enumerable: true,
        get: () => Reflect.get(owner, key, owner),
      });
      continue;
    }
    if (kind === CapabilityKind.callback) {
      let callback: unknown = Reflect.get(owner, key, owner);
      // Owner-side method invocation must not give a consumer callback the private owner as `this`.
      const bridge = (value: unknown) =>
        typeof value === "function"
          ? (...args: unknown[]) => Reflect.apply(value, projection, args)
          : value;
      Reflect.set(owner, key, bridge(callback), owner);
      Object.defineProperty(projection, key, {
        enumerable: true,
        get: () => callback,
        set: (value: unknown) => {
          assertLive();
          Reflect.set(owner, key, bridge(value), owner);
          callback = value;
        },
      });
      continue;
    }
    const invoke = (args: unknown[]) => {
      assertLive();
      const method: unknown = overrides.has(key)
        ? overrides.get(key)
        : Reflect.get(owner, key, owner);
      if (typeof method !== "function") throw new TypeError(`Missing runtime capability: ${key}`);
      return Reflect.apply(method, owner, args);
    };
    Object.defineProperty(projection, key, {
      enumerable: true,
      value:
        kind === CapabilityKind.async
          ? async (...args: unknown[]) => invoke(args)
          : (...args: unknown[]) => invoke(args),
    });
  }
  return Object.freeze(projection);
}

type PhysicalStop = () => void | Promise<void>;

function joinStop({
  owner,
  stop,
  physicalStops,
  cleanupDebt,
}: {
  owner: object;
  stop: PhysicalStop;
  physicalStops: Map<object, PhysicalStop>;
  cleanupDebt: Map<object, Promise<void>>;
}): Promise<void> {
  let joined: Promise<void>;
  try {
    joined = Promise.resolve(stop());
  } catch (error) {
    joined = Promise.reject(error);
  }
  cleanupDebt.set(owner, joined);
  void joined.then(
    () => {
      cleanupDebt.delete(owner);
      physicalStops.delete(owner);
    },
    () => {},
  );
  return joined;
}

function stopFailures(results: readonly PromiseSettledResult<void>[]): unknown[] {
  return results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
}

/** The page is the sole owner. Duplicate bundles share only the guard, not a service locator. */
/** Waffle's own Preview 1 launch has no thread workers; its script launchers defer to it. */
function launcherThreads(
  launch: GuestLauncher,
  trusted: boolean,
): AdapterExecution["threads"] | undefined {
  if (trusted) return "refuse";
  if (interpreterLaunchers.has(launch)) return "interpreter";
  return undefined;
}

function sourceTime(): number | undefined {
  try {
    return performance.now();
  } catch {
    return undefined;
  }
}

export function createRuntime(options: RuntimeOptions = {}): Runtime {
  const observeOperations = options.observeOperations === true;
  // Read once: the hand-out latch and the hand-out itself must see the same embedder code.
  const { processHost } = options;
  const preview1Worker = options.workers?.preview1;
  const processOwnerWorker = options.workers?.processOwner;
  const filesystemWorker = options.workers?.fs;
  if (owners[ownerKey] !== undefined) throw new Error("A live page runtime already owns this page");
  const token: { display?: Promise<RuntimeDisplayOwner | undefined>; disposal?: Promise<void> } =
    {};
  owners[ownerKey] = token;
  let hostIdentity: ReturnType<typeof snapshotHostIdentity>;
  let reservations: RuntimeReservations;
  let restoreControlAllocator: () => void;
  try {
    hostIdentity = snapshotHostIdentity(options?.hostIdentity);
    const declared: unknown = options.sharedMemory;
    // Only omission selects the default; null, foreign and recovered defaults are refused.
    const platform =
      declared === undefined ? defaultSharedMemoryPlatform : validateDeclaration(declared);
    reservations = pageSharedMemoryLedger(platform).openRuntime(platform);
    restoreControlAllocator = installSharedControlAllocator((length) =>
      reservations.buffer("control", { kind: "fixed-buffer", length: bytes(length) }),
    );
  } catch (error) {
    if (owners[ownerKey] === token) delete owners[ownerKey];
    throw error;
  }
  let filesystem: SharedFilesystem;
  let identities: ProcessIdentityAllocator;
  let registry: ExecutableRegistry | undefined;
  try {
    if (typeof SharedArrayBuffer !== "function")
      throw new Error("Page runtime requires SharedArrayBuffer and cross-origin isolation");
    identities = new ProcessIdentityAllocator();
    const settings: SharedFilesystemOptions = {
      ...options.filesystem,
      ...(options.mounts ? { mounts: options.mounts } : {}),
      ...(options.filesystemBudget ? { filesystemBudget: options.filesystemBudget } : {}),
      ...(options.workspaceOwnership ? { workspaceOwnership: options.workspaceOwnership } : {}),
      worker: filesystemWorker,
    };
    filesystem = new SharedFilesystem(
      settings,
      options.onStartupStage,
      reservations,
      filesystemWorker !== undefined,
    );
  } catch (error) {
    // As in a failed disposal, Workers that did not stop keep the charges and this page's guard.
    if (error instanceof FilesystemStartupStopError) throw error;
    reservations.dispose();
    restoreControlAllocator();
    if (owners[ownerKey] === token) delete owners[ownerKey];
    throw error;
  }
  const releaseConstruction = () => {
    reservations.dispose();
    restoreControlAllocator();
    if (owners[ownerKey] === token) delete owners[ownerKey];
  };
  const releaseOnceStopped = () => {
    if (filesystem.stopped) releaseConstruction();
  };
  /** Release once the filesystem's whole disposal, not a caller's bounded wait on it, settles. */
  const releaseOnceRetired = () => {
    void filesystem
      .retire()
      .catch(() => {})
      .then(releaseOnceStopped);
  };
  /**
   * A construction failed after the filesystem started: stop its Workers and free this page, as a
   * failed startup does. Workers that cannot be stopped keep the charges and the page guard until
   * the filesystem's own disposal proves them stopped, whatever else that disposal reports.
   */
  const abandonConstruction = (failure: unknown): never => {
    try {
      filesystem.abandon(failure);
    } catch (kept) {
      releaseOnceRetired();
      throw kept;
    }
    // A requested stop is not a proven one: an unproven kernel exit keeps the page until its proof.
    if (filesystem.stopped) releaseConstruction();
    else releaseOnceRetired();
    throw failure;
  };
  /** A construction step after the filesystem started; see `abandonConstruction`. */
  const constructing = <T>(step: () => T): T => {
    try {
      return step();
    } catch (error) {
      return abandonConstruction(error);
    }
  };
  const adapters = new Map<string, AdapterExecution>();
  const bindings = new ExecutableBindingStore<RegisteredExecutable | ScriptExecutable>({
    statFileIdentity: (path) => filesystem.statFileIdentity(path),
    inFlightHostWrite: (path) => filesystem.inFlightHostWrite(path),
    setHostWriteObserver: (observer) => filesystem.setHostWriteObserver(observer),
  });
  let registryActivation: Promise<ExecutableRegistry> | undefined;
  const getRegistry = (): Promise<ExecutableRegistry> => {
    registryActivation ??= import("./proc/registry.js").then(
      ({ createExecutableLeaseHandle, ExecutableRegistry }) => {
        const rawWasmLaunch = programLauncher(runtime);
        const rawWasmExecution: AdapterExecution = Object.freeze({
          kind: "guest",
          threads: "refuse",
          launch: (context: ProcessContext) =>
            ownLaunch(() =>
              rawWasmLaunch(
                { ...context, identity: createProcessIdentity(context, hostIdentity) },
                service!,
              ),
            ),
        });
        registry = new ExecutableRegistry({
          bindings,
          rawWasmAdapter: "waffle-preview1",
          rawWasmExecution,
          acquireLease: async (path, cwdContext, signal) => {
            const acquired = await filesystem.acquireExecutableLease(path, cwdContext, signal);
            if (!acquired) return undefined;
            return createExecutableLeaseHandle(
              acquired,
              (id, maxBytes) => filesystem.readExecutableLease(id, maxBytes),
              (id) => filesystem.releaseExecutableLease(id),
            );
          },
          probe: (path, cwdContext) => filesystem.probeExecutable(path, cwdContext),
          compileRawWasm: async (lease) => {
            assertLive();
            lease.retain();
            let readHeld = true;
            let readStarted = false;
            const releaseReadHold = () => {
              if (!readHeld) return;
              readHeld = false;
              lease.release();
            };
            try {
              const [
                { compileInterruptibleRevision, MAX_ACTIVE_REWRITE_BYTES },
                { inspectThreadSource, declareThreadModule },
              ] = await Promise.all([
                import("./interrupt/loader-internal.js"),
                import("./memory/declarations.js"),
              ]);
              let threadDecl: ReturnType<typeof inspectThreadSource> | undefined;
              const revisionKey = `${lease.fileIdentity}\0${lease.contentVersion}`;
              const compiled = await compileInterruptibleRevision(
                revisionKey,
                lease.size,
                async () => {
                  readStarted = true;
                  try {
                    assertLive();
                    return await lease.readAll(MAX_ACTIVE_REWRITE_BYTES);
                  } finally {
                    releaseReadHold();
                  }
                },
                (bytes) => {
                  threadDecl = inspectThreadSource(bytes);
                  return threadDecl ? InterruptProfile.Supervised : InterruptProfile.Ordinary;
                },
              );
              if (threadDecl) declareThreadModule(compiled, threadDecl);
              assertLive();
              return compiled;
            } finally {
              if (!readStarted) releaseReadHold();
            }
          },
        });
        return registry;
      },
    );
    return registryActivation;
  };
  const launching = new Set<Promise<ProcessHandle>>();
  const physicalStops = new Map<object, PhysicalStop>();
  const cleanupDebt = new Map<object, Promise<void>>();
  const consumers = new Set<RuntimeConsumer>();
  const disposalHooks = new Set<() => void | Promise<void>>();
  let disposed = false;
  let host: BrowserProcessBroker | undefined;
  let ownedActivation: Promise<BrowserProcessBroker> | undefined;
  let activation: Promise<ProcessService> | undefined;
  let displayOwner: RuntimeDisplayOwner | undefined;
  let ownedDisplay: Promise<RuntimeDisplayOwner | undefined> | undefined;
  let displayActivation: Promise<RuntimeDisplay> | undefined;
  let ownedNetwork: Promise<RuntimeNetworkOwner | undefined> | undefined;
  let networkOwner: RuntimeNetworkOwner | undefined;
  let networkActivation: Promise<RuntimeNetwork> | undefined;
  let disposal: Promise<void> | undefined;
  let disposalPreparation: Promise<() => Promise<void>> | undefined;
  let terminationFence: Promise<void> | undefined;
  let service: ProcessService | undefined;
  /**
   * Latched before the process service, or a command root's buffers, reach embedder code:
   * through `processes()`, an injected host, an embedder Preview 1 or process-owner Worker, a
   * host adapter, or a guest adapter other than `installPrograms`' own Preview 1 launch.
   * `runtime.run` borrows the process owner through `commandOwners` and never latches.
   */
  let processesHandedOut =
    processHost !== undefined || preview1Worker !== undefined || processOwnerWorker !== undefined;
  // Embedder code can reach every process's lanes too: none is refunded before its receipt. An
  // embedder filesystem Worker keeps only the lanes posted to it; the filesystem tracks those.
  if (processesHandedOut) filesystem.handOutLanes();
  /** One-way: from here every live and later command root's buffers and lanes stay charged. */
  const handOutProcesses = () => {
    if (processesHandedOut) return;
    processesHandedOut = true;
    filesystem.handOutLanes();
    host?.exposeCommandRoots();
  };
  let commandOwner: CommandOwner | undefined;
  let hostService: HostProcessService | undefined;
  const assertLive = () => {
    if (disposed) throw new Error("Runtime is disposed");
  };
  const liveCall = <T>(operation: () => Promise<T>): Promise<T> => {
    if (disposed) return Promise.reject(new Error("Runtime is disposed"));
    return operation();
  };
  // One loader per source function, so a program registered at several paths compiles once.
  const sourceModules = new WeakMap<object, Executable["module"]>();
  const sourceModule = (
    source: Uint8Array | (() => Uint8Array | Promise<Uint8Array>),
    onLoad: ProgramDefinition["onLoad"],
  ) => {
    const shared = typeof source === "function" ? sourceModules.get(source) : undefined;
    if (shared) return shared;
    let sourceOrModule:
      | Uint8Array<ArrayBuffer>
      | (() => Uint8Array | Promise<Uint8Array>)
      | WebAssembly.Module = source instanceof Uint8Array ? new Uint8Array(source) : source;
    const module = async () => {
      assertLive();
      const ownedSource = sourceOrModule;
      if (ownedSource instanceof WebAssembly.Module) return ownedSource;
      onLoad?.({ kind: ProgramLoadKind.PREPARING });
      try {
        assertLive();
        // Load compiler helpers before invoking the source loader so function-loader output
        // reserves active budget and takes its private snapshot with no intervening await.
        const [
          { compileInterruptibleOwned, programStage },
          { inspectThreadSource, declareThreadModule },
        ] = await Promise.all([
          import("./interrupt/loader-internal.js"),
          import("./memory/declarations.js"),
        ]);
        assertLive();
        const sourceStart = sourceTime();
        const bytes = typeof ownedSource === "function" ? await ownedSource() : ownedSource;
        const sourceEnd = sourceTime();
        if (!(bytes instanceof Uint8Array))
          throw new TypeError("Program source loader must return Wasm bytes");
        if (sourceStart !== undefined && sourceEnd !== undefined)
          programStage("source", sourceStart, { bytes: bytes.byteLength }, sourceEnd);
        let threaded: ReturnType<typeof inspectThreadSource> | undefined;
        const compiled = await compileInterruptibleOwned(
          bytes,
          (snapshot) => {
            threaded = inspectThreadSource(snapshot);
            return threaded ? InterruptProfile.Supervised : InterruptProfile.Ordinary;
          },
          { alreadyOwned: typeof ownedSource !== "function" },
        );
        if (threaded) declareThreadModule(compiled, threaded);
        assertLive();
        onLoad?.({ kind: "loaded" });
        sourceOrModule = compiled;
        return compiled;
      } catch (error) {
        onLoad?.({ kind: "error", error });
        throw error;
      }
    };
    if (typeof source === "function") sourceModules.set(source, module);
    return module;
  };
  const buildProgramDefinition = (
    name: string,
    program: ProgramDefinition,
  ): RegisteredExecutable | ScriptExecutable => {
    assertLive();
    if (!name || !program || (!program.command && !program.adapter))
      throw new TypeError("Program and adapter names are required");
    if (
      !name.startsWith("/") ||
      name === "/" ||
      name
        .slice(1)
        .split("/")
        .some((part) => !part || part === "." || part === "..")
    ) {
      throw new TypeError(
        "Program name must be an absolute canonical file path, for example /bin/bun; create its file with runtime.filesystem.writeFile before spawning",
      );
    }
    if (bindings.hasPath(name)) throw new Error(`Program already registered: ${name}`);
    if (program.adapter && !adapters.has(program.adapter))
      throw new Error(`Unknown adapter: ${program.adapter}`);
    const execution = program.adapter ? adapters.get(program.adapter) : undefined;
    const source = program.source;
    const module = program.module;
    if (source !== undefined && module !== undefined)
      throw new TypeError("A program must choose either source bytes or a cooperative module");
    if (program.command) {
      const command = checkedCommand(program);
      return Object.freeze({
        command: Object.freeze({
          ...command,
          ...(command.marker ? { marker: new Uint8Array(command.marker) } : {}),
          load: commandLoader(command.load, program.onLoad),
        }),
      });
    }
    if (program.script) {
      if (source !== undefined || module !== undefined || program.cooperative !== undefined)
        throw new TypeError("A script must declare only its interpreter and preparation");
      if (
        !program.script.interpreter.startsWith("/") ||
        typeof program.script.prepare !== "function"
      )
        throw new TypeError(
          "Scripts require an absolute interpreter path and preparation function",
        );
      return Object.freeze({
        adapter: program.adapter,
        execution,
        script: {
          interpreter: program.script.interpreter,
          prepare: sharedPreparation(program.script.prepare, program.onLoad, assertLive),
        },
        onLoad: program.onLoad,
      });
    }
    if (source !== undefined) {
      if (program.cooperative !== undefined)
        throw new TypeError("Source bytes use interrupt admission, not cooperative module trust");
      if (!(source instanceof Uint8Array) && typeof source !== "function")
        throw new TypeError("Program source must provide Wasm bytes");
      return Object.freeze({
        adapter: program.adapter,
        execution,
        interruptible: true,
        module: sourceModule(source, program.onLoad),
      });
    }
    // oxlint-disable-next-line typescript/no-unnecessary-boolean-literal-compare -- Validates untyped runtime input: only the literal `true` passes, not any truthy value.
    if (program.cooperative !== true)
      throw new TypeError("Compiled modules require cooperative: true");
    if (!(module instanceof WebAssembly.Module) && typeof module !== "function")
      throw new TypeError("Program module must provide a compiled WebAssembly.Module");
    return Object.freeze({ adapter: program.adapter, execution, interruptible: false, module });
  };
  const commandLoads = new WeakMap<RegisteredCommand["load"], RegisteredCommand["load"]>();
  const commandLoader = (load: RegisteredCommand["load"], onLoad: ProgramDefinition["onLoad"]) => {
    const existing = commandLoads.get(load);
    if (existing) return existing;
    const shared = async (): Promise<HostCommand> => {
      assertLive();
      onLoad?.({ kind: ProgramLoadKind.PREPARING });
      try {
        const run = await load();
        if (typeof run !== "function") throw new TypeError("Command loader must return a function");
        assertLive();
        onLoad?.({ kind: "loaded" });
        return run;
      } catch (error) {
        onLoad?.({ kind: "error", error });
        throw error;
      }
    };
    commandLoads.set(load, shared);
    return shared;
  };
  const ownLaunch = (
    launch: () => ProcessHandle | Promise<ProcessHandle>,
  ): Promise<ProcessHandle> => {
    let launched: ProcessHandle | Promise<ProcessHandle>;
    try {
      launched = launch();
    } catch (error) {
      launched = Promise.reject(error);
    }
    const pending = Promise.resolve(launched).then((handle) => {
      if (!handle || typeof handle.terminate !== "function")
        throw new TypeError("Launcher must return a process handle");
      let stopping: Promise<void> | undefined;
      const owned: ProcessHandle = {
        terminate() {
          stopping ??= Promise.resolve().then(async () => {
            if (terminationFence) await terminationFence;
            await handle.terminate();
            physicalStops.delete(owned);
          });
          return stopping;
        },
      };
      physicalStops.set(owned, owned.terminate);
      return owned;
    });
    launching.add(pending);
    void pending.then(
      () => launching.delete(pending),
      () => launching.delete(pending),
    );
    return pending;
  };
  const borrowedFilesystem = constructing(() =>
    borrow<RuntimeFilesystem>(filesystem, filesystemCapabilities, assertLive),
  );
  const registerAdapter = (
    name: string,
    kind: AdapterExecution["kind"],
    launch: GuestLauncher,
    threads?: AdapterExecution["threads"],
  ): (() => void) => {
    assertLive();
    if (!name || typeof launch !== "function")
      throw new TypeError("Adapter name and launcher are required");
    if (adapters.has(name)) throw new Error(`Adapter already registered: ${name}`);
    const execution: AdapterExecution = Object.freeze({
      kind,
      launch: (context: ProcessContext) =>
        ownLaunch(() =>
          launch({ ...context, identity: createProcessIdentity(context, hostIdentity) }, service!),
        ),
      ...(threads ? { threads } : {}),
    });
    adapters.set(name, execution);
    let registered = true;
    return () => {
      if (!registered) return;
      registered = false;
      if (!disposed && adapters.get(name) === execution) adapters.delete(name);
    };
  };
  const suspend = (failures: unknown[]) => {
    if (!host) return;
    try {
      host.suspend();
    } catch (error) {
      failures.push(error);
    }
  };
  const finishDisposal = (prepared: Promise<() => Promise<void>>, retry: boolean) => {
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    disposal = token.disposal = promise;
    void prepared
      .then(
        (finish) => finish(),
        (error: unknown) => {
          if (retry) host?.suspend();
          throw error;
        },
      )
      .then(
        () => {
          disposalPreparation = undefined;
          resolve();
        },
        (error: unknown) => {
          if (host?.ownerStopFailure || filesystem.kernelStopFailure) disposal = undefined;
          else disposalPreparation = undefined;
          reject(error);
        },
      );
    return promise;
  };
  const activateProcesses = (): Promise<ProcessService> => {
    if (disposed) return Promise.reject(new Error("Runtime is disposed"));
    if (activation) return activation;
    const pendingHost = Promise.resolve().then(async (): Promise<BrowserProcessBroker> => {
      await programCollection.awaitStartupSettled();
      programCollection.assertCoherent();
      const [activeRegistry, { ProcessTable }] = await Promise.all([
        getRegistry(),
        import("./proc/table.js"),
      ]);
      const table = new ProcessTable(identities);
      const hostOptions: BrowserProcessBrokerOptions = {
        reservations,
        processesPrivate: () => !processesHandedOut,
        hostIdentity,
        filesystem: {
          connect: (identity, operations, park) =>
            operations
              ? filesystem.connectObserved(identity, operations, park)
              : filesystem.connect(identity, undefined, park),
          connectSibling: (identity, park) => filesystem.connectSibling(identity, park),
          detachSibling: (sibling) => filesystem.detachSibling(sibling),
          revoke: (identity) => filesystem.revoke(identity),
          reap: (identity) => filesystem.reapProcess(identity),
          quiesce: (identity) => filesystem.quiesce(identity),
          releaseLanes: (identity, unmapped) => filesystem.releaseLanes(identity, unmapped),
          stageSuccessor: (source, keptFds, cwd, keptIncarnations, park, targets) =>
            filesystem.stageSuccessor(source, keptFds, cwd, keptIncarnations, park, targets),
          initProcessCwd: (identity, cwd) => filesystem.initProcessCwd(identity, cwd),
          setTtyTable: (pid, buffer) => filesystem.setTtyTable(pid, buffer),
          attachSpawned: (template, child, park) => filesystem.attachSpawned(template, child, park),
          exitSpawned: (pid, retiresChildContextKey) =>
            filesystem.exitSpawned(pid, retiresChildContextKey),
          exposeProcess: (pid) => filesystem.exposeProcess(pid),
          openSpawnLane: (stopped) => filesystem.openSpawnLane(stopped),
          fenceSpawnLane: (laneId) => filesystem.fenceSpawnLane(laneId),
          releaseSpawnLane: (laneId) => filesystem.releaseSpawnLane(laneId),
          onWatchWake: (listener) => filesystem.onWatchWake(listener),
          onOwnerLost: (listener) => filesystem.onOwnerLost(listener),
          pidForLane: (laneId) => filesystem.pidForLane(laneId),
        },
        identities,
        registry: activeRegistry,
        table,
        onProcessAdmission: options.onProcessAdmission,
        observeOperations,
        notificationWorker: options.workers?.notification,
        processOwnerWorker,
        memoryGroups: options.memoryGroups,
        assertProgramsCoherent: () => programCollection.assertCoherent(),
        activateSocketRouter: async () => {
          if (disposed) return undefined;
          await runtime.network();
          return networkOwner?.ensureSocketRouter();
        },
        currentSocketRouter: () => networkOwner?.currentSocketRouter(),
        launchCommand: (context, capabilities) =>
          ownLaunch(async () => {
            const { runCommand } = await import("./proc/command-runner.js");
            assertLive();
            return runCommand(context, capabilities);
          }),
        launch: (context) => {
          assertLive();
          if (!context.execution) throw new Error(`Unbound adapter: ${context.adapter}`);
          return context.execution.launch(context);
        },
      };
      const created = await (processHost
        ? processHost(hostOptions)
        : import("./browser/process-broker.js").then(
            ({ BrowserProcessBroker }) => new BrowserProcessBroker(hostOptions),
          ));
      host = created;
      if (observeOperations && !disposed) {
        await prepareOperationDiagnostics(
          created,
          () => disposed,
          () => {
            if (host === created) host = undefined;
          },
        );
      }
      return created;
    });
    ownedActivation = pendingHost;
    const pendingActivation = pendingHost.then(
      (owner) => {
        assertLive();
        const supervisors = new WeakMap<ProcessSupervisor, RuntimeSupervisor>();
        const ready = async () => {
          assertLive();
          const supervisor = await owner.ready();
          assertLive();
          let borrowed = supervisors.get(supervisor);
          if (!borrowed) {
            borrowed = borrow<RuntimeSupervisor>(supervisor, supervisorCapabilities, assertLive);
            supervisors.set(supervisor, borrowed);
          }
          return borrowed;
        };
        // Every caller but the runtime's own Preview 1 launcher holds a handed-out service, and the
        // hand-out latch already keeps every lane its transports and launches carry charged.
        service = borrow<ProcessService>(
          owner,
          processCapabilities,
          assertLive,
          new Map<PropertyKey, unknown>([["ready", ready]]),
        );
        commandOwner = {
          broker: owner,
          identity: () => filesystem.createPrivateIdentity(),
        };
        return service;
      },
      (error: unknown) => {
        if (!host && !disposed && activation === pendingActivation) {
          activation = undefined;
        }
        throw error;
      },
    );
    activation = pendingActivation;
    return activation;
  };
  const runtime: Runtime = {
    sharedMemory: Object.freeze({
      snapshot: () => reservations.snapshot(),
      check: (plan) => reservations.check(plan),
    }),
    hostIdentity,
    get programs() {
      return programCollection.view;
    },
    filesystem: borrowedFilesystem,
    mounts: Object.freeze<MountManager>({
      list: () => filesystem.mounts.list(),
      mount: (spec) => liveCall(() => filesystem.mounts.mount(spec)),
      bind: (source, at, bindOptions) =>
        liveCall(() => filesystem.mounts.bind(source, at, bindOptions)),
      unmount: (id, unmountOptions) =>
        liveCall(() => filesystem.mounts.unmount(id, unmountOptions)),
    }),
    createViewPort(grants) {
      assertLive();
      return filesystem.createViewPort(grants);
    },
    identities,
    get disposed() {
      return disposed;
    },
    openTerminal(options = {}) {
      assertLive();
      if (options === null || typeof options !== "object")
        throw new TypeError("Terminal options must be an object");
      const cols = validateTerminalDimension(options.cols ?? 80, "cols");
      const rows = validateTerminalDimension(options.rows ?? 24, "rows");
      return createRuntimeTerminalShell({
        runtime,
        disposeSignal: commandDisposalSignal(runtime),
        cols,
        rows,
        loadBackend: (initialCols, initialRows, isClosed) =>
          import("./browser/host-terminal.js").then(({ createHostTerminalBackend }) =>
            createHostTerminalBackend(runtime, initialCols, initialRows, isClosed),
          ),
      });
    },
    spawn(executable, args, options) {
      assertLive();
      programCollection.assertCoherent();
      const started = performance.now();
      const input = snapshotCommand(executable, { ...options, args, filesystem: "runtime-root" });
      if (isRuntimeTerminal(input.terminal)) {
        const handle = lookupRuntimeTerminal(input.terminal);
        if (!handle || handle.runtime !== runtime)
          throw new TypeError("Terminal belongs to another runtime");
        if (handle.isClosed()) throw new Error("Terminal is closed");
      }
      let active: RunningCommand | undefined;
      let killedAt: number | undefined;
      const pending = import("./proc/start-command.js").then(
        ({ startPreparedCommand }) =>
          (active = startPreparedCommand(runtime, executable, input, started, killedAt)),
      );
      const result = pending.then((command) => command.result);
      function kill() {
        if (active) void active.signal(9);
        else killedAt ??= performance.now();
        return result;
      }
      return {
        result,
        kill,
        async signal(signal) {
          if (signal === 9) {
            kill();
            return;
          }
          await (await pending).signal(signal);
        },
      };
    },
    async run(executable, args, options) {
      return runtime.spawn(executable, args, options).result;
    },
    onDispose(cleanup) {
      assertLive();
      if (typeof cleanup !== "function") throw new TypeError("Runtime cleanup must be a function");
      const hook = () => cleanup();
      disposalHooks.add(hook);
      return () => {
        disposalHooks.delete(hook);
      };
    },
    operationDiagnostics() {
      assertLive();
      if (!observeOperations) return { status: "disabled" };
      return host?.operationDiagnostics() ?? { status: "empty" };
    },
    registerAdapter(name, launch) {
      // Only `installPrograms`' own Preview 1 launcher keeps the service inside the runtime.
      const trusted = trustedLaunchers.has(launch);
      if (!trusted) handOutProcesses();
      return registerAdapter(name, "guest", launch, launcherThreads(launch, trusted));
    },
    registerHostAdapter(name, launch) {
      assertLive();
      handOutProcesses();
      if (typeof launch !== "function") throw new TypeError("Host launcher is required");
      return registerAdapter(name, "host", (context) => {
        hostService ??= borrow<HostProcessService>(service!, hostProcessCapabilities, assertLive);
        return launch(context, hostService);
      });
    },
    registerProgram(name, program) {
      const executable = buildProgramDefinition(name, program);
      const releaseDirect = bindings.registerDirect(name, executable);
      let registered = true;
      return () => {
        if (!registered) return;
        registered = false;
        if (disposed) return;
        releaseDirect();
      };
    },
    retainConsumer(consumer) {
      assertLive();
      // Capture authority and callbacks before admission. Accessors can reenter disposal;
      // the final liveness check prevents inserting behind its synchronous ownership snapshot.
      const identity = consumer.filesystem;
      const filesystem = { ...identity, revocations: identity.revocations.slice() };
      const revoke = consumer.revoke.bind(consumer),
        stop = consumer.stop.bind(consumer);
      assertLive();
      const owned: RuntimeConsumer = { filesystem, revoke, stop };
      consumers.add(owned);
      physicalStops.set(owned, stop);
      return () => {
        // Disposal now owns this fence and stop, including releases from cancellation hooks.
        if (disposed) return;
        consumers.delete(owned);
        physicalStops.delete(owned);
      };
    },
    display() {
      if (disposed) return Promise.reject(new Error("Runtime is disposed"));
      ownedDisplay ??= import("./browser/display/owner.js").then(({ createDisplayOwner }) => {
        if (disposed) return undefined;
        displayOwner = createDisplayOwner(assertLive, { worker: options.workers?.gpu });
        return displayOwner;
      });
      token.display = ownedDisplay;
      displayActivation ??= ownedDisplay.then((owner) => {
        assertLive();
        if (!owner) throw new Error("Runtime is disposed");
        return owner.display;
      });
      return displayActivation;
    },
    network() {
      if (disposed) return Promise.reject(new Error("Runtime is disposed"));
      if (networkActivation) return networkActivation;
      const canceled = new Error("Runtime is disposed");
      const checkNetworkOwner = () => {
        if (disposed) throw canceled;
      };
      const socketBridge = filesystem.socketKernelBridge();
      const pending = import("./browser/net/runtime.js")
        .then(({ createRuntimeNetwork }) =>
          disposed
            ? undefined
            : createRuntimeNetwork(
                checkNetworkOwner,
                (guest, directory) => filesystem.attachSocketScope(guest, directory),
                {
                  fs: socketBridge,
                  allocatePinTable: (length) =>
                    reservations.buffer("control", {
                      kind: "fixed-buffer",
                      length: bytes(length),
                    }),
                  releasePinTable: (buffer) => reservations.release("control", buffer),
                },
              ),
        )
        .then((owner) => {
          if (!owner) return undefined;
          if (disposed) {
            void owner.dispose().catch(() => {});
            return undefined;
          }
          const unsubClosed = socketBridge.onSocketLastFdClosed((endpointId) => {
            if (!disposed) owner.sockets.onLastFdClosed(endpointId);
          });
          const unsubRef = socketBridge.onSocketLastRefDrop((endpointId) => {
            if (!disposed) owner.sockets.onLastRef(endpointId);
          });
          return {
            ...owner,
            async dispose(): Promise<void> {
              unsubClosed();
              unsubRef();
              await owner.dispose();
            },
          };
        })
        .catch((error: unknown) => {
          if (error !== canceled) throw error;
          return undefined;
        });
      ownedNetwork = pending;
      networkActivation = pending.then((owner) => {
        assertLive();
        if (!owner) throw new Error("Runtime is disposed");
        networkOwner = owner;
        return owner.network;
      });
      return networkActivation;
    },
    processes() {
      // The service, and every record it reaches, leaves the runtime here.
      handOutProcesses();
      return activateProcesses();
    },
    dispose() {
      // A caller stops waiting once the kernel's exit is overdue; disposal itself goes on.
      if (disposal) return filesystem.boundedByKernelExit(disposal);
      if (disposalPreparation)
        return filesystem.boundedByKernelExit(finishDisposal(disposalPreparation, true));
      disposed = true;
      filesystem.cancelUnsentStartup();
      // Every wait on the kernel from here on, requests already in flight included, is timed.
      filesystem.beginShutdown();
      networkOwner?.fenceListeners();
      const watchRetirement = filesystem.stopWatches();
      const programRemoval = programCollection.close();
      void programRemoval.catch(() => {});
      let releaseTermination!: () => void;
      terminationFence = new Promise<void>((resolve) => {
        releaseTermination = resolve;
      });
      const failures: unknown[] = [];
      const throwFailures = (errors = failures) => {
        if (errors.length === 1) throw errors[0];
        if (errors.length > 1) {
          throw new AggregateError(errors, "Runtime disposal failed");
        }
      };
      const pendingStartup =
        filesystem.vfs.persistent &&
        (filesystem.state.status === SharedFilesystemStatus.Opening ||
          filesystem.state.status === SharedFilesystemStatus.Waiting);
      disposalPreparation = Promise.resolve().then(async () => {
        const attempt = async (operation: () => unknown, errors = failures) => {
          try {
            await operation();
          } catch (error) {
            errors.push(error);
          }
        };
        // Initialization is owned too. A factory already in flight cannot escape teardown.
        if (ownedActivation) {
          const suspendedHost = host;
          await attempt(async () => {
            host = await ownedActivation;
          });
          if (host !== suspendedHost) suspend(failures);
        }
        // A controller may be awaiting an adapter's launch handle when suspension wins.
        // Its late handle and asynchronous stop still belong to this page, not the next owner.
        while (launching.size) await Promise.allSettled(Array.from(launching));
        await attempt(() => watchRetirement);
        if (!pendingStartup && !filesystem.ownershipLost) {
          filesystem.beginRuntimeDispose();
          await attempt(() => filesystem.drainForDisposal());
        }
        // Keep the backend and relays alive while every admitted filesystem request fences.
        const failuresBeforeFences = failures.length;
        await Promise.all(
          [
            attempt(() => host?.quiesce()),
            attempt(() => filesystem.quiesce(filesystem.rootIdentity)),
          ].concat(
            Array.from(consumers, (consumer) =>
              attempt(() => filesystem.quiesce(consumer.filesystem)),
            ),
          ),
        );
        // Rejection is not a proof of quiescence. Retain consumers, filesystem and the page
        // guard until this page is destroyed rather than allowing a new owner to overlap them.
        if (failures.length !== failuresBeforeFences) {
          suspend(failures);
          throwFailures();
        }
        const stops = Array.from(physicalStops);
        const hostOwner = host;
        const hostStop = hostOwner?.dispose.bind(hostOwner);
        releaseTermination();
        const stopped = await Promise.allSettled(
          stops.map(([owner, stop]) => joinStop({ owner, stop, physicalStops, cleanupDebt })),
        );
        failures.push(...stopFailures(stopped));
        const beforeDisplay = failures.length;
        if (ownedDisplay) {
          const pendingDisplay = ownedDisplay;
          await attempt(async () => (await pendingDisplay)?.dispose());
        }
        if (displayOwner?.retained() && failures.length === beforeDisplay)
          failures.push(new Error("Display retirement is retained"));
        if (failures.length !== beforeDisplay) throwFailures();
        let network: RuntimeNetworkOwner | undefined;
        if (ownedNetwork) await attempt(async () => (network = await ownedNetwork));
        if (network) await attempt(() => network?.dispose());
        // Unsettled socket cleanup needs the filesystem: retain it like a failed physical stop.
        const networkFailed = network?.retained() ?? false;
        let finalized = false;
        return async () => {
          const stopErrors: unknown[] = [];
          if (hostOwner && hostStop)
            await attempt(
              () => joinStop({ owner: hostOwner, stop: hostStop, physicalStops, cleanupDebt }),
              stopErrors,
            );
          if (networkFailed || cleanupDebt.size) throwFailures(failures.concat(stopErrors));
          if (!finalized) {
            finalized = true;
            await attempt(() => programRemoval);
            const hooks = Array.from(disposalHooks);
            disposalHooks.clear();
            await Promise.all(hooks.map((hook) => attempt(hook)));
            consumers.clear();
          }
          await attempt(() => filesystem.retire(), stopErrors);
          const unendedGroups = hostOwner?.unendedMemoryGroups?.() ?? 0;
          if (unendedGroups)
            stopErrors.push(
              new Error(
                `${unendedGroups} memory groups remain unended after filesystem retirement`,
              ),
            );
          // Workers that did not stop may still map their lanes: keep the charges and this page's
          // guard, so no successor starts over them. A failure after they stopped, such as the
          // final sync, is still reported below.
          if (!filesystem.stopped || unendedGroups) throwFailures(failures.concat(stopErrors));
          reservations.dispose();
          restoreControlAllocator();
          adapters.clear();
          bindings.clear();
          if (owners[ownerKey] === token) delete owners[ownerKey];
          throwFailures(failures.concat(stopErrors));
        };
      });
      const pendingDisposal = finishDisposal(disposalPreparation, false);
      // Publish owned process outcomes before consumer callbacks or display revocation can wake
      // guests. Physical stops still wait for terminationFence and the existing quiescence gates.
      suspend(failures);
      commandDisposals.get(runtime)?.abort();
      // Wake page operations before activation/drain can await startup. Keep the worker
      // and any acquired ownership alive until admitted consumer sections have fenced;
      // the normal final filesystem.dispose() then performs the startup abort handshake.
      if (pendingStartup) {
        try {
          filesystem.revoke(filesystem.rootIdentity);
        } catch (error) {
          failures.push(error);
        }
      }
      // Suspension itself remains synchronous so no new work can race teardown admission.
      for (const consumer of consumers) {
        try {
          filesystem.revoke(consumer.filesystem);
        } catch (error) {
          failures.push(error);
        }
        try {
          consumer.revoke();
        } catch (error) {
          failures.push(error);
        }
      }
      try {
        displayOwner?.suspend();
      } catch (error) {
        failures.push(error);
      }
      return filesystem.boundedByKernelExit(pendingDisposal);
    },
  };
  if (preview1Worker !== undefined) preview1Workers.set(runtime, preview1Worker);
  // Register private installer filesystem hooks before `ProgramCollection` runs startup installs.
  programFsOwners.set(runtime, {
    writeFileExclusive: (path, data, opts) =>
      filesystem.writeFileExclusiveReceipt(path, data, opts.mode),
    matchFileContent: (path, expected, opts) => filesystem.matchFileContent(path, expected, opts),
    replaceFileIfMatches: async (path, data, opts) => {
      const replaced = await filesystem.replaceFileIfMatches(path, data, opts);
      return replaced
        ? { fileIdentity: replaced.file, contentVersion: replaced.contentVersion }
        : undefined;
    },
    removeFileIfMatches: (path, opts) => filesystem.removeFileIfMatches(path, opts),
    reserveProgramBinding: (path, program, ownerGroupId) => {
      const executable = buildProgramDefinition(path, program);
      return bindings.reservePath(path, executable, ownerGroupId);
    },
    beginScriptRebind: (fileIdentity) => bindings.beginFileRebind(fileIdentity),
    rebindScriptGroup: (ownerGroupId, oldRevision, nextRevision) =>
      bindings.rebindGroupRevision(ownerGroupId, oldRevision, nextRevision),
  });
  const programHost: ProgramHost = {
    path: () => bindings.pathDirectories(),
    load: async (path) => {
      assertLive();
      return (await getRegistry()).prepare(path, "/", assertLive);
    },
    // Launches the interpreter registration that script admission checked, never a new lookup.
    launchInterpreter: async (interpreter, context, _service) => {
      const selected = context.interpreter;
      if (!selected)
        throw new Error(`Interpreter was not admitted with this script: ${interpreter}`);
      const { adapter, execution } = selected;
      if (!execution) throw new Error(`Unbound interpreter adapter: ${adapter}`);
      // A nested script's own dispatch takes the next admitted interpreter, if any.
      return execution.launch({
        ...context,
        adapter,
        execution,
        interpreter: selected.interpreter,
      });
    },
  };
  runtimeInterpreterLaunchers.add(programHost.launchInterpreter);
  // The embedder's program options are read here, and their getters may throw.
  const programCollection = constructing(() => {
    const collection = new ProgramCollection(runtime, programHost, options.programs);
    collection.initialize();
    return collection;
  });
  // `runtime.run` reaches the process owner here, never through `processes()`.
  commandOwners.set(runtime, async () => {
    await activateProcesses();
    return commandOwner!;
  });
  return Object.freeze(runtime);
}

async function prepareOperationDiagnostics(
  created: BrowserProcessBroker,
  isDisposed: () => boolean,
  clearHost: () => void,
): Promise<void> {
  try {
    await created.prepareOperationDiagnostics();
  } catch (error) {
    if (isDisposed()) throw error;
    await disposeFailedBroker(created, error);
    if (!isDisposed()) clearHost();
    throw error;
  }
}

async function disposeFailedBroker(created: BrowserProcessBroker, error: unknown): Promise<void> {
  try {
    await created.dispose();
  } catch (cleanupError) {
    throw new AggregateError([error, cleanupError], "Process activation cleanup failed");
  }
}

function sharedPreparation(
  prepare: () => Promise<void>,
  onLoad: ProgramDefinition["onLoad"],
  assertLive: () => void,
): () => Promise<void> {
  let pending: Promise<void> | undefined;
  return () => {
    if (pending) return pending;
    assertLive();
    onLoad?.({ kind: ProgramLoadKind.PREPARING });
    const attempt = Promise.resolve().then(prepare).then(assertLive);
    pending = attempt;
    void attempt.catch((error: unknown) => {
      if (pending === attempt) pending = undefined;
      onLoad?.({ kind: "error", error });
    });
    return attempt;
  };
}

function checkedCommand(program: ProgramDefinition): RegisteredCommand {
  if (
    program.adapter !== undefined ||
    program.source !== undefined ||
    program.module !== undefined ||
    program.script !== undefined ||
    program.cooperative !== undefined
  )
    throw new TypeError("A command must declare only its command definition");
  if (program.command?.signals !== undefined && program.command.signals !== "delegated")
    throw new TypeError("Unknown command signal policy");
  if (!program.command || typeof program.command.load !== "function")
    throw new TypeError("Command loader is required");
  return program.command;
}
