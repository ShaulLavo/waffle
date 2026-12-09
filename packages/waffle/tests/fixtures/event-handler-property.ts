/** An event-handler property of a native Worker or MessagePort. */
export type EventHandlerProperty = "onmessage" | "onerror";

export interface EventHandlerAccessor<T> {
  get?(): T | null;
  set(handler: T | null): void;
}

/**
 * Shadows a native event-handler accessor on one Worker or MessagePort so a test can observe or
 * wrap the handler the code under test assigns. The native accessor lives on the host prototype,
 * so only an own accessor can intercept the assignment.
 */
export function interceptEventHandler<T>(
  target: Worker | MessagePort,
  property: EventHandlerProperty,
  accessor: EventHandlerAccessor<T>,
): void {
  Object.defineProperty(target, property, { configurable: true, ...accessor });
}
