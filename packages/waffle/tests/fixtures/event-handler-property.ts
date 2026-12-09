export interface EventHandlerAccessor<T> {
  get?(): T | null;
  set(handler: T | null): void;
}

/**
 * Shadows a native event-handler accessor on one Worker or MessagePort so a test can observe or
 * wrap the handler the code under test assigns. The native accessor lives on the host prototype,
 * so only an own accessor can intercept the assignment. `onerror` exists only on Worker.
 */
export function interceptEventHandler<T>(
  target: Worker,
  property: "onmessage" | "onerror",
  accessor: EventHandlerAccessor<T>,
): void;
export function interceptEventHandler<T>(
  target: MessagePort,
  property: "onmessage",
  accessor: EventHandlerAccessor<T>,
): void;
export function interceptEventHandler<T>(
  target: Worker | MessagePort,
  property: "onmessage" | "onerror",
  accessor: EventHandlerAccessor<T>,
): void {
  Object.defineProperty(target, property, { configurable: true, ...accessor });
}
