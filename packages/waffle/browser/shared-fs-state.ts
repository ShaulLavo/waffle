import type { FileHandle } from "../core/filesystem.js";

/** @public Lifecycle status reported by the shared filesystem state observer. */
export const SharedFilesystemStatus = {
  Opening: "opening",
  Waiting: "waiting",
  Ready: "ready",
  Failed: "failed",
  Disposed: "disposed",
} as const;
export type SharedFilesystemStatus =
  (typeof SharedFilesystemStatus)[keyof typeof SharedFilesystemStatus];

export interface SharedFilesystemState {
  readonly status: SharedFilesystemStatus;
  readonly error?: Error;
  readonly lockGrantedAt?: number;
}

/**
 * Called with each new state. The filesystem does not wait for a returned promise, and a
 * rejection from it is the observer's own to report.
 */
export type SharedFilesystemStateObserver = (
  state: SharedFilesystemState,
) => void | PromiseLike<void>;

export interface StatOptions {
  readonly follow?: boolean;
}

export interface DirectoryHandleLease {
  readonly handle: FileHandle;
  release(): void;
}

export type ResolvedEntry = { readonly path: string } & (
  | { readonly kind: "file" | "dir" | "socket" | "fifo" }
  | { readonly kind: "symlink"; readonly target: string }
);

export interface RemoveCondition {
  readonly ifContent: Uint8Array;
}
