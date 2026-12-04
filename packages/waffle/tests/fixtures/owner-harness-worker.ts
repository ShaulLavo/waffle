import { ProcessOwnerService, type OwnerControlMessage } from "../../proc/owner/service.ts";
import type { OwnerImage } from "../../proc/owner/spawn.ts";

/**
 * The production process owner on its own thread, for tests whose guest client spawns with the
 * blocking `spawn`. An `echo` returns after every launch the owner already posted, because each
 * spawn without a kernel call finishes within the turn that claimed it.
 */
declare const self: Worker;
const service = new ProcessOwnerService({ postMessage: (message) => self.postMessage(message) });
let registrationProbe: MessagePort | undefined;
self.onmessage = (event: MessageEvent) => {
  const message = event.data as
    | OwnerControlMessage
    | { type: "echo"; id: number }
    | { type: "observe-registration"; port: MessagePort };
  if (message.type === "observe-registration") {
    registrationProbe = message.port;
    return;
  }
  if (message.type === "echo") {
    self.postMessage(message);
    return;
  }
  service.handle(message);
  if (message.type === "image" && registrationProbe) {
    observeRegistration(message.key, registrationProbe);
    registrationProbe = undefined;
  }
};

function observeRegistration(key: number, port: MessagePort): void {
  port.onmessage = (event: MessageEvent) => {
    if (event.data === "fault") {
      self.postMessage({ type: "fault", message: "owner fault injected after image registration" });
      return;
    }
    const images = Reflect.get(service, "images") as Map<number, OwnerImage>;
    const image = images.get(key);
    if (!image) throw new Error("The production image registration is gone");
    port.postMessage({
      directory: readShared(image.root.directory),
      registry: readShared(image.root.pipeRegistry.buffer),
      ...(image.commandTransfer ? { transfer: readShared(image.commandTransfer) } : {}),
      ...(image.lane ? { lane: writeLane(image.lane.buffer) } : {}),
    });
  };
  port.postMessage("mapped");
}

function readShared(buffer: SharedArrayBuffer): number {
  Atomics.load(new Uint8Array(buffer), 0);
  return buffer.byteLength;
}

function writeLane(buffer: SharedArrayBuffer): number {
  const words = new Int32Array(buffer);
  Atomics.store(words, 0, 42);
  return Atomics.load(words, 0);
}
