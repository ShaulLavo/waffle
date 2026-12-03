import { Errno, VfsErrnoError, type ErrnoCode } from "../errno.js";
import type { JsonValue, WorkspaceMetadata } from "./types.js";

/** The most UTF-8 bytes a workspace's metadata may take as JSON. */
export const MAX_WORKSPACE_METADATA_BYTES = 4096;
/** The deepest nesting of objects and arrays a workspace's metadata may hold. */
const MAX_DEPTH = 64;

/** Errors this validator raised. `has` never runs a Proxy trap, unlike `instanceof`. */
const raised = new WeakSet<object>();
const ownError = (errno: ErrnoCode, message: string): VfsErrnoError => {
  const error = new VfsErrnoError(errno, message);
  raised.add(error);
  return error;
};
const invalid = (message: string): VfsErrnoError => ownError(Errno.EINVAL, message);
const tooLarge = (): VfsErrnoError =>
  ownError(
    Errno.EFBIG,
    `Workspace metadata exceeds ${MAX_WORKSPACE_METADATA_BYTES} bytes of JSON or ${MAX_DEPTH} levels`,
  );

const encoder = new TextEncoder();

/** The JSON bytes left before the limit; every value charges what it adds to the JSON text. */
class Budget {
  private left = MAX_WORKSPACE_METADATA_BYTES;

  charge(bytes: number): void {
    this.left -= bytes;
    if (this.left < 0) throw tooLarge();
  }

  /** A JSON string's UTF-8 bytes. Each UTF-16 unit takes at least one, so a longer one fails first. */
  chargeString(text: string): void {
    if (text.length > this.left) throw tooLarge();
    this.charge(encoder.encode(JSON.stringify(text)).byteLength);
  }
}

/** The value of `owner`'s own enumerable data property `key`; anything else fails `EINVAL`. */
function dataProperty(owner: object, key: PropertyKey): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(owner, key);
  if (!descriptor) throw invalid("Workspace metadata arrays must not have holes");
  if (!("value" in descriptor) || !descriptor.enumerable) {
    throw invalid("Workspace metadata may hold only plain enumerable data properties");
  }
  return descriptor.value as unknown;
}

/**
 * Whether `value`'s prototype is null or some realm's `Object.prototype`, the one root object a
 * plain object can inherit from. Checked by shape, so an iframe's or worker's JSON passes too.
 */
function isPlainObjectPrototype(prototype: object | null): boolean {
  return prototype === null || Object.getPrototypeOf(prototype) === null;
}

function copyArray(value: readonly unknown[], depth: number, budget: Budget): JsonValue[] {
  // Every realm's `Array.prototype` is itself an array; a subclass's prototype is not.
  if (!Array.isArray(Object.getPrototypeOf(value))) {
    throw invalid("Workspace metadata arrays must be plain arrays");
  }
  const { length } = value;
  // Brackets and commas, charged before anything walks a huge array.
  budget.charge(2 + Math.max(0, length - 1));
  if (Reflect.ownKeys(value).length !== length + 1) {
    throw invalid("Workspace metadata arrays must hold only their elements");
  }
  return Array.from({ length }, (_, index) => copyValue(dataProperty(value, index), depth, budget));
}

function copyObject(value: object, depth: number, budget: Budget): WorkspaceMetadata {
  if (!isPlainObjectPrototype(Object.getPrototypeOf(value) as object | null)) {
    throw invalid("Workspace metadata objects must be plain objects");
  }
  const keys = Reflect.ownKeys(value);
  budget.charge(2 + Math.max(0, keys.length - 1));
  const copy: Record<string, JsonValue> = {};
  for (const key of keys) {
    if (typeof key !== "string") throw invalid("Workspace metadata keys must be strings");
    budget.chargeString(key);
    budget.charge(1);
    // Defined, not assigned: a JSON key named `__proto__` is data, never the prototype setter.
    Object.defineProperty(copy, key, {
      value: copyValue(dataProperty(value, key), depth, budget),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return copy;
}

function copyNumber(value: number, budget: Budget): number {
  if (!Number.isFinite(value) || Object.is(value, -0)) {
    throw invalid("Workspace metadata numbers must be finite and not -0");
  }
  budget.charge(String(value).length);
  return value;
}

/**
 * A detached copy of one JSON value, read once from its own data properties. A value JSON cannot
 * carry exactly fails `EINVAL`; one past the byte or depth bound fails `EFBIG` as soon as the walk
 * reaches the bound, before anything serializes it.
 */
function copyValue(value: unknown, depth: number, budget: Budget): JsonValue {
  if (value === null) {
    budget.charge(4);
    return null;
  }
  if (typeof value === "boolean") {
    budget.charge(value ? 4 : 5);
    return value;
  }
  if (typeof value === "number") return copyNumber(value, budget);
  if (typeof value === "string") {
    budget.chargeString(value);
    return value;
  }
  if (typeof value !== "object") throw invalid(`Workspace metadata cannot hold a ${typeof value}`);
  if (depth >= MAX_DEPTH) throw tooLarge();
  if (Array.isArray(value)) return copyArray(value, depth + 1, budget);
  return copyObject(value, depth + 1, budget);
}

/**
 * A detached copy of `metadata` once it is checked to be a plain JSON object within the bounds.
 * Inspecting an exotic input can throw, for example a revoked Proxy or a trap that throws its own
 * error: that fails `EINVAL` too.
 */
export function checkedWorkspaceMetadata(metadata: unknown): WorkspaceMetadata {
  try {
    if (typeof metadata !== "object" || metadata === null || Array.isArray(metadata)) {
      throw invalid("Workspace metadata must be a JSON object");
    }
    return copyObject(metadata, 1, new Budget());
  } catch (error) {
    // Only this validator's own errors pass; anything an input's trap throws is invalid input.
    if (typeof error === "object" && error !== null && raised.has(error)) throw error;
    throw invalid("Workspace metadata could not be read as plain JSON");
  }
}
