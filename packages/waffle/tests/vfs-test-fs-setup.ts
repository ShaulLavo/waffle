/**
 * The state of a test filesystem instance's setup, which the kernel Worker stores in the word the
 * constructor waits on. A setup that fails or never finishes fails the constructor instead of
 * leaving the guest's first synchronous call waiting for a lane that never attaches.
 */
export const InstanceSetup = {
  PENDING: 0,
  READY: 1,
  FAILED: 2,
} as const;

/** How long a constructor waits for its setup: a hang cap, far above any real setup. */
export const INSTANCE_SETUP_CAP_MS = 60_000;
