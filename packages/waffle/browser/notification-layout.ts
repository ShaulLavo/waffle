// Int32 cells of one guest's notification connection state, shared by the guest scope, the relay
// bridge and the relay worker. No imports: the relay worker must not load the page-side bridge.

export const NotificationCell = {
  /** Bumped (and notified) to wake the guest or to settle the lifetime observer. */
  Sequence: 0,
  /** Disposal fence: `NotificationFence.Closed` once the scope is disposed. */
  Fence: 1,
  /** Id of the park the guest may be sleeping on; `NotificationPark.None` when retired. */
  ActivePark: 2,
} as const;

export const NotificationFence = {
  Open: 0,
  Closed: 1,
} as const;

export const NotificationPark = {
  None: 0,
} as const;

/** What a notification wait returns once its scope is disposed, ahead of any platform result.
 * Lives in this import-free module so the network helper can compare it without loading the
 * scope. */
export const NOTIFICATION_WAIT_CLOSED = "closed";
export type NotificationWaitClosed = typeof NOTIFICATION_WAIT_CLOSED;

/** `type` of the messages on a guest's relay port: requests from the guest, then replies. */
export const NotificationRelayType = {
  Arm: "arm",
  Park: "park",
  Dispose: "dispose",
  Armed: "armed",
  Error: "error",
} as const;
