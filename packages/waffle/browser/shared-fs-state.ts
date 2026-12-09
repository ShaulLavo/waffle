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
