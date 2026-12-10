/** An own field of a native error that error formatting and diagnostics may read. */
export type HostileErrorField = "name" | "message" | "stack" | "cause" | "errors";

/**
 * Installs a hostile own `field` on a native error, as foreign code can: a throwing or changing
 * accessor, or a value of an unexpected type. Native errors define these fields as data, so a
 * typed assignment can install neither form.
 */
export function hostileErrorField(
  error: Error,
  field: HostileErrorField,
  descriptor: PropertyDescriptor,
): void {
  Object.defineProperty(error, field, descriptor);
}
