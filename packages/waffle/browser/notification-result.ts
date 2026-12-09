/** What a notification wait returns once its scope is disposed, ahead of any platform result.
 * Held apart from `notification-wait.ts` so the network helper can compare it without loading
 * the scope. */
export const NOTIFICATION_WAIT_CLOSED = "closed";
export type NotificationWaitClosed = typeof NOTIFICATION_WAIT_CLOSED;
