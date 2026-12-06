import {
  bootstrapGuestWorker,
  type GuestWorkerRequest,
  type GuestWorkerEvent,
} from "../thread/guest-worker.ts";

export interface GuestFixtureRequest extends GuestWorkerRequest {
  /** "ready" replaces natives once the guest is admitted; "iterator" poisons array iteration first. */
  poison: "none" | "ready" | "iterator";
}
export type GuestFixtureEvent = GuestWorkerEvent | { kind: "poison-armed" };
function poisonNatives(): void {
  const denied = () => {
    throw new Error("guest-mutable native observed private state");
  };
  Atomics.load = denied;
  Atomics.store = denied;
  Atomics.wait = denied;
  Atomics.notify = denied;
  MessagePort.prototype.postMessage = denied;
  MessagePort.prototype.close = denied;
  DataView.prototype.setUint32 = denied;
  DataView.prototype.setBigUint64 = denied;
  DataView.prototype.getUint32 = denied;
  DataView.prototype.getBigUint64 = denied;
  Number.isSafeInteger = denied;
  globalThis.BigInt = denied as unknown as BigIntConstructor;
  globalThis.Number = denied as unknown as NumberConstructor;
  Object.defineProperty(WebAssembly.Memory.prototype, "buffer", {
    get: denied,
    configurable: true,
  });
  let armed = false;
  try {
    Atomics.load(new Int32Array(new SharedArrayBuffer(4)), 0);
  } catch {
    armed = true;
  }
  if (!armed) throw new Error("native observer did not arm");
  self.postMessage({ kind: "poison-armed" } satisfies GuestFixtureEvent);
}
function poisonArrayIteration(): void {
  const denied = () => {
    throw new Error("guest-mutable array iterator observed private state");
  };
  const arrayIterator = Object.getPrototypeOf([][Symbol.iterator]());
  Array.prototype[Symbol.iterator] = denied;
  arrayIterator.next = denied;
}
self.onmessage = ({ data }: MessageEvent<GuestFixtureRequest>) => {
  self.onmessage = null;
  if (data.poison === "iterator") poisonArrayIteration();
  void bootstrapGuestWorker(data, {
    postMessage(event) {
      if (event.kind === "ready" && data.poison === "ready") poisonNatives();
      self.postMessage(event);
    },
    addEventListener: (type, listener) => self.addEventListener(type, listener),
    removeEventListener: (type, listener) => self.removeEventListener(type, listener),
  }).catch((error) => {
    throw error;
  });
};
