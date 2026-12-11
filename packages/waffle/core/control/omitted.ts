/**
 * `value`, or `fallback` only when the caller omitted it. Unlike `??`, this keeps a `null` from
 * an untyped host caller, so the validation after it refuses the `null` instead of defaulting it.
 */
export function omittedOr<T, F>(value: T | undefined, fallback: F): T | F {
  if (value === undefined) return fallback
  return value
}
