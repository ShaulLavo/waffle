// Formatting a thrown value never throws: `throw Object.create(null)` has no toString, and String()
// on it raises a TypeError that would interrupt whatever was reporting it.

/** A message for any thrown value: the Error's message, String(value), or a plain fallback. */
export function describe(value: unknown): string {
  try {
    if (value instanceof Error) return value.message;
    return String(value);
  } catch {
    try {
      return Object.prototype.toString.call(value);
    } catch {
      return "[unprintable value]";
    }
  }
}

/** Any thrown value, falsy and unprintable ones included, as an Error that keeps it as its cause. */
export function asError(value: unknown): Error {
  if (value instanceof Error) return value;
  return new Error(`rejected with ${typeof value} ${describe(value)}`, { cause: value });
}
