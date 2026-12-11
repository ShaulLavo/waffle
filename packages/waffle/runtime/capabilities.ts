import type { BrowserProcessBroker } from "../browser/process-broker.js";
import type { SharedFilesystem } from "../browser/shared-fs.js";
import type { ProcessSupervisor } from "../proc/supervisor.js";

/** Filesystem authority is borrowed. Only the page runtime can close its service. */
export type RuntimeFilesystem = Omit<
  SharedFilesystem,
  | "host"
  | "rootIdentity"
  | "dispose"
  | "attachSocketScope"
  | "socketKernelBridge"
  | "serveKernelEndpoints"
  | "kernelPipeCount"
  | "onWatchWake"
  | "onOwnerLost"
  | "contextForLane"
  | "connectSibling"
  | "stageSuccessor"
  | "publishImage"
  | "initProcessCwd"
  | "setTtyTable"
  | "setProcessDirectory"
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
  // Embedders spawn through the process owner (`runtime.spawn`, `runtime.run`). The owner's
  // admitted reservation and the supervisor tests' `reserveSpawn` stay private to the page.
  | "reserveSpawn"
  | "reserveAdmittedSpawn"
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
/** A trusted owner promises this image runs only host work. Ordinary children are allowed.
 * Global host JavaScript remains trusted; this is not a sandbox for the registering owner. */
export type HostProcessService = Omit<ProcessService, "takeWorker">;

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

export function borrowFilesystem(
  owner: SharedFilesystem,
  assertLive: () => void,
): RuntimeFilesystem {
  return borrow<RuntimeFilesystem>(owner, filesystemCapabilities, assertLive);
}

/** The service's `ready()` hands out one borrowed view per supervisor, never the supervisor. */
export function borrowProcessService(
  owner: BrowserProcessBroker,
  assertLive: () => void,
): ProcessService {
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
  return borrow<ProcessService>(
    owner,
    processCapabilities,
    assertLive,
    new Map<PropertyKey, unknown>([["ready", ready]]),
  );
}

export function borrowHostService(
  service: ProcessService,
  assertLive: () => void,
): HostProcessService {
  return borrow<HostProcessService>(service, hostProcessCapabilities, assertLive);
}
