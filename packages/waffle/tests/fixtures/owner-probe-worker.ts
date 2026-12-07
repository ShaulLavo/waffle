import { ProcessOwnerService, type OwnerControlMessage } from "../../proc/owner/service.ts";
import type { OwnerImage } from "../../proc/owner/spawn.ts";

/** A real process owner with probe ports for tests that inject Worker stop and send failures. */
declare const self: Worker;
let spawnProbe: MessagePort | undefined;
const releaseSpawn = Promise.withResolvers<void>();
const service = new ProcessOwnerService(
  { postMessage: (message) => self.postMessage(message) },
  (step) => {
    if (step !== "prepared" || !spawnProbe) return;
    spawnProbe.postMessage("prepared");
    return releaseSpawn.promise;
  },
);
let registrationProbe: MessagePort | undefined;
self.onmessage = (event: MessageEvent) => {
  const message = event.data as
    | OwnerControlMessage
    | { type: "echo"; id: number }
    | { type: "observe-registration"; port: MessagePort }
    | { type: "observe-spawn"; port: MessagePort };
  if (message.type === "observe-registration") {
    registrationProbe = message.port;
    return;
  }
  if (message.type === "observe-spawn") {
    spawnProbe = message.port;
    spawnProbe.onmessage = observeSpawn;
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

function observeSpawn(event: MessageEvent): void {
  if (event.data === "fault") {
    self.postMessage({ type: "fault", message: "owner fault injected during spawn" });
    return;
  }
  if (event.data === "release") {
    releaseSpawn.resolve();
    return;
  }
  // The accepted spawn's image: its lane holds the claimed request.
  const images = Reflect.get(service, "images") as Map<number, OwnerImage>;
  const image = Array.from(images.values()).find(
    (each) => Number(Atomics.load(new BigInt64Array(each.lane.area.lane, 0, 1), 0) & 0xffn) === 2,
  );
  if (!image) throw new Error("No accepted spawn request");
  spawnProbe?.postMessage({
    lane: readShared(image.lane.area.lane),
    body: readShared(image.lane.area.body),
  });
}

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
      lane: writeLane(image.lane.area.lane),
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
