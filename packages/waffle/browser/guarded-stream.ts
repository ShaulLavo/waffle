import {
  objectCreate,
  objectGetPrototypeOf,
  reflectGet,
  reflectSet,
  reflectApply,
  ProxyConstructor,
  MapConstructor,
  mapHas,
  mapGet,
  mapSet,
  objectFreeze,
} from "../proc/intrinsics.ts";
import type { Stream } from "../core/descriptors.js";

/** The stream methods that must pass the admission check before they run. */
const GuardedStreamMethod = objectFreeze({
  READ: "read",
  WRITE: "write",
  TRY_READ: "tryRead",
  TRY_WRITE: "tryWrite",
  READINESS: "readiness",
  RECV: "recv",
  SHUTDOWN: "shutdown",
  ACCEPT: "accept",
} as const);

function guardsAdmission(key: PropertyKey): boolean {
  return (
    key === GuardedStreamMethod.READ ||
    key === GuardedStreamMethod.WRITE ||
    key === GuardedStreamMethod.TRY_READ ||
    key === GuardedStreamMethod.TRY_WRITE ||
    key === GuardedStreamMethod.READINESS ||
    key === GuardedStreamMethod.RECV ||
    key === GuardedStreamMethod.SHUTDOWN ||
    key === GuardedStreamMethod.ACCEPT
  );
}

function wrapStreamMethod(
  stream: Stream,
  key: PropertyKey,
  value: Function,
  checkActive: () => void,
  owned: ((stream: Stream) => void) | undefined,
) {
  if (key === "forProcess") {
    return (pid: number) => {
      checkActive();
      return guardedStream(reflectApply(value, stream, [pid]), checkActive, owned);
    };
  }
  if (guardsAdmission(key)) {
    return (...args: unknown[]) => {
      checkActive();
      return reflectApply(value, stream, args);
    };
  }
  return (...args: unknown[]) => reflectApply(value, stream, args);
}

/** Preserve endpoint prototypes, private receivers and optional immediate I/O while guarding
 * every admission operation. Cleanup remains available after logical death. */
export function guardedStream(
  stream: Stream,
  checkActive: () => void,
  owned?: (stream: Stream) => void,
): Stream {
  const methods = new MapConstructor<PropertyKey, unknown>();
  // Keep instanceof identity without proxying frozen own properties: wrapped methods must
  // differ from their originals, which a non-configurable target property would forbid.
  const target: Stream = objectCreate(objectGetPrototypeOf(stream));
  const handler: ProxyHandler<Stream> & { __proto__: null } = {
    __proto__: null,
    set(target, key, value, receiver) {
      if (key !== "fdflags") return reflectSet(target, key, value, receiver);
      checkActive();
      return reflectSet(stream, key, value, stream);
    },
    get(_target, key) {
      const value = reflectGet(stream, key, stream);
      if (typeof value !== "function") return value;
      if (mapHas(methods, key)) return mapGet(methods, key);
      const method = wrapStreamMethod(stream, key, value, checkActive, owned);
      mapSet(methods, key, method);
      return method;
    },
  };
  const guarded = new ProxyConstructor(target, handler);
  owned?.(guarded);
  return guarded;
}
