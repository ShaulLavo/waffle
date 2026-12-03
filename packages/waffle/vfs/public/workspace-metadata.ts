import { Errno, VfsErrnoError, type ErrnoCode } from "../errno.js";
import type { JsonValue, WorkspaceMetadata } from "./types.js";

/** The most UTF-8 bytes a workspace's metadata may take as JSON. */
export const MAX_WORKSPACE_METADATA_BYTES = 4096;
/** The deepest nesting of objects and arrays a workspace's metadata may hold. */
const MAX_DEPTH = 64;

const encoder = new TextEncoder();

/**
 * One validation call: the JSON bytes left before the limit, where every value charges what it
 * adds to the JSON text, and the errors this call raised. Each call owns its errors, so one saved
 * from an earlier call and rethrown by a trap is foreign.
 */
class Walk {
  private left = MAX_WORKSPACE_METADATA_BYTES;
  private readonly raised = new WeakSet<object>();

  /** Whether this call raised `error`. `has` never runs a Proxy trap, unlike `instanceof`. */
  raisedHere(error: unknown): boolean {
    return typeof error === "object" && error !== null && this.raised.has(error);
  }

  invalid(message: string): VfsErrnoError {
    return this.own(Errno.EINVAL, message);
  }

  tooLarge(): VfsErrnoError {
    return this.own(
      Errno.EFBIG,
      `Workspace metadata exceeds ${MAX_WORKSPACE_METADATA_BYTES} bytes of JSON or ${MAX_DEPTH} levels`,
    );
  }

  charge(bytes: number): void {
    this.left -= bytes;
    if (this.left < 0) throw this.tooLarge();
  }

  /** A JSON string's UTF-8 bytes. Each UTF-16 unit takes at least one, so a longer one fails first. */
  chargeString(text: string): void {
    if (text.length > this.left) throw this.tooLarge();
    this.charge(encoder.encode(JSON.stringify(text)).byteLength);
  }

  private own(errno: ErrnoCode, message: string): VfsErrnoError {
    const error = new VfsErrnoError(errno, message);
    this.raised.add(error);
    return error;
  }
}

/** The value of `owner`'s own enumerable data property `key`; anything else fails `EINVAL`. */
function dataProperty(owner: object, key: PropertyKey, walk: Walk): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(owner, key);
  if (!descriptor) throw walk.invalid("Workspace metadata arrays must not have holes");
  if (!("value" in descriptor) || !descriptor.enumerable) {
    throw walk.invalid("Workspace metadata may hold only plain enumerable data properties");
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

function copyArray(value: readonly unknown[], depth: number, walk: Walk): JsonValue[] {
  // Every realm's `Array.prototype` is itself an array; a subclass's prototype is not.
  if (!Array.isArray(Object.getPrototypeOf(value))) {
    throw walk.invalid("Workspace metadata arrays must be plain arrays");
  }
  const { length } = value;
  // Brackets and commas, charged before anything walks a huge array.
  walk.charge(2 + Math.max(0, length - 1));
  if (Reflect.ownKeys(value).length !== length + 1) {
    throw walk.invalid("Workspace metadata arrays must hold only their elements");
  }
  return Array.from({ length }, (_, index) =>
    copyValue(dataProperty(value, index, walk), depth, walk),
  );
}

function copyObject(value: object, depth: number, walk: Walk): WorkspaceMetadata {
  if (!isPlainObjectPrototype(Object.getPrototypeOf(value) as object | null)) {
    throw walk.invalid("Workspace metadata objects must be plain objects");
  }
  const keys = Reflect.ownKeys(value);
  walk.charge(2 + Math.max(0, keys.length - 1));
  const copy: Record<string, JsonValue> = {};
  for (const key of keys) {
    if (typeof key !== "string") throw walk.invalid("Workspace metadata keys must be strings");
    walk.chargeString(key);
    walk.charge(1);
    // Defined, not assigned: a JSON key named `__proto__` is data, never the prototype setter.
    Object.defineProperty(copy, key, {
      value: copyValue(dataProperty(value, key, walk), depth, walk),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return copy;
}

function copyNumber(value: number, walk: Walk): number {
  if (!Number.isFinite(value) || Object.is(value, -0)) {
    throw walk.invalid("Workspace metadata numbers must be finite and not -0");
  }
  walk.charge(String(value).length);
  return value;
}

/**
 * A detached copy of one JSON value, read once from its own data properties. A value JSON cannot
 * carry exactly fails `EINVAL`; one past the byte or depth bound fails `EFBIG` as soon as the walk
 * reaches the bound, before anything serializes it.
 */
function copyValue(value: unknown, depth: number, walk: Walk): JsonValue {
  if (value === null) {
    walk.charge(4);
    return null;
  }
  if (typeof value === "boolean") {
    walk.charge(value ? 4 : 5);
    return value;
  }
  if (typeof value === "number") return copyNumber(value, walk);
  if (typeof value === "string") {
    walk.chargeString(value);
    return value;
  }
  if (typeof value !== "object")
    throw walk.invalid(`Workspace metadata cannot hold a ${typeof value}`);
  if (depth >= MAX_DEPTH) throw walk.tooLarge();
  if (Array.isArray(value)) return copyArray(value, depth + 1, walk);
  return copyObject(value, depth + 1, walk);
}

/**
 * A detached copy of `metadata` once it is checked to be a plain JSON object within the bounds.
 * Inspecting an exotic input can throw, for example a revoked Proxy or a trap that throws its own
 * error: that fails `EINVAL` too.
 */
export function checkedWorkspaceMetadata(metadata: unknown): WorkspaceMetadata {
  const walk = new Walk();
  try {
    if (typeof metadata !== "object" || metadata === null || Array.isArray(metadata)) {
      throw walk.invalid("Workspace metadata must be a JSON object");
    }
    return copyObject(metadata, 1, walk);
  } catch (error) {
    // Only this call's own errors pass; anything an input's trap throws is invalid input.
    if (walk.raisedHere(error)) throw error;
    throw walk.invalid("Workspace metadata could not be read as plain JSON");
  }
}
