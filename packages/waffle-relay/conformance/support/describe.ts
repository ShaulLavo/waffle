// Formatting a thrown value never throws. `throw Object.create(null)` has no toString, a revoked
// proxy throws on `instanceof`, and an Error's message can be a throwing getter; any of these must
// not interrupt whatever is reporting it.

/** A message for any thrown value: the Error's message, String(value), or a plain fallback. */
export function describe(value: unknown): string {
  try {
    if (value instanceof Error) return String(value.message);
    return String(value);
  } catch {
    try {
      return Object.prototype.toString.call(value);
    } catch {
      return "[unprintable value]";
    }
  }
}

/** Any thrown value as an Error with a readable message, keeping the value as its cause. */
export function asError(value: unknown): Error {
  try {
    if (value instanceof Error && typeof value.message === "string") return value;
  } catch {}
  let kind = "value";
  try {
    kind = typeof value;
  } catch {}
  return new Error(`rejected with ${kind} ${describe(value)}`, { cause: value });
}
