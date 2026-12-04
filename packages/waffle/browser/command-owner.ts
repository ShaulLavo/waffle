import type { BrowserProcessBroker } from "./process-broker.js";
import type { GuestLauncher, Runtime } from "../runtime.js";
import type { VfsIdentity } from "../vfs/runtime-bridge.js";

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
export const commandDisposals = new WeakMap<Runtime, AbortController>();
