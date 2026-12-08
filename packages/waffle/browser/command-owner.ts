import type { BrowserProcessBroker } from "./process-broker.js";
import type { GuestLauncher, Runtime } from "../runtime.js";
import type { VfsIdentity } from "../vfs/runtime-bridge.js";
import type { WorkerProcessTransport } from "../proc/worker-client.js";

/** What `runtime.run` borrows privately from the runtime that owns a process service. */
export interface CommandOwner {
  readonly broker: BrowserProcessBroker;
  /** Mint a filesystem identity whose lane never leaves the runtime. */
  identity(): VfsIdentity;
}

/**
 * Each runtime's command owner, activating its process layer without handing the process
 * service to anyone: `runtime.processes()` would.
 */
export const commandOwners = new WeakMap<Runtime, () => Promise<CommandOwner>>();
/**
 * Launchers that keep the process service inside the runtime. Registering any other adapter
 * hands the service, and every process directory it reaches, to embedder code.
 */
export const trustedLaunchers = new WeakSet<GuestLauncher>();
/** The runtime's own dispatch from a script to its registered interpreter's adapter. */
export const runtimeInterpreterLaunchers = new WeakSet<object>();
/** Package script launchers with no hook that run only that dispatch. */
export const interpreterLaunchers = new WeakSet<GuestLauncher>();
export const commandDisposals = new WeakMap<Runtime, AbortController>();

/** Returns the runtime's shared disposal abort signal for commands and host terminals. */
export function commandDisposalSignal(runtime: Runtime): AbortSignal {
  let disposing = commandDisposals.get(runtime);
  if (!disposing) commandDisposals.set(runtime, (disposing = new AbortController()));
  return disposing.signal;
}

type Release = ReturnType<typeof Promise.withResolvers<void>>;
/** Command roots by whether `runtime.run` has let go of them. */
const commandRootHolds = new WeakMap<WorkerProcessTransport, Release>();
function hold(root: WorkerProcessTransport): Release {
  let held = commandRootHolds.get(root);
  if (!held) commandRootHolds.set(root, (held = Promise.withResolvers<void>()));
  return held;
}
/** Settles once run-command no longer reaches `root`: no stop, wake or output drain. */
export function commandRootReleased(root: WorkerProcessTransport): Promise<void> {
  return hold(root).promise;
}
export function releaseCommandRoot(root: WorkerProcessTransport): void {
  hold(root).resolve();
}
