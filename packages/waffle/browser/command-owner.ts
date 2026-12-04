import type { BrowserProcessBroker } from "./process-broker.js";
import type { ProcessService, Runtime } from "../runtime.js";
import type { VfsIdentity } from "../vfs/runtime-bridge.js";

/** What `runtime.run` borrows privately from the runtime that owns a process service. */
export interface CommandOwner {
  readonly broker: BrowserProcessBroker;
  /** Mint a filesystem identity whose lane never leaves the runtime. */
  identity(): VfsIdentity;
  /** No Worker took that identity: return its lane once the kernel let go of it. */
  release(identity: VfsIdentity): void;
}

export const commandOwners = new WeakMap<ProcessService, CommandOwner>();
export const commandDisposals = new WeakMap<Runtime, AbortController>();
