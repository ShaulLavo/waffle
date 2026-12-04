import {
  ProcessOwnerService,
  type OwnerControlMessage,
  type OwnerImageMessage,
} from "../../proc/owner/service.ts";
import type { OwnerImage } from "../../proc/owner/spawn.ts";

/**
 * The production process owner on its own thread, for tests whose guest client spawns with the
 * blocking `spawn`. An `echo` returns after every launch the owner already posted, because each
 * spawn without a kernel call finishes within the turn that claimed it.
 */
declare const self: Worker;
let spawnProbe: MessagePort | undefined;
let capturedSpawn: OwnerImageMessage | undefined;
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
  if (spawnProbe && message.type === "spawn") capturedSpawn = message;
  if (spawnProbe && message.type === "image" && message.port) {
    message.port.addEventListener("message", (event: MessageEvent<OwnerImageMessage>) => {
      capturedSpawn = event.data;
    });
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
    capturedSpawn = undefined;
    releaseSpawn.resolve();
    return;
  }
  const request = capturedSpawn?.request as
    | {
        resources: { endpoint: { buffer: SharedArrayBuffer } }[];
        cells: SharedArrayBuffer[];
        worker?: { probe?: SharedArrayBuffer };
      }
    | undefined;
  if (!request) throw new Error("No accepted spawn request");
  if (request.worker?.probe) {
    spawnProbe?.postMessage({ probe: readShared(request.worker.probe) });
    return;
  }
  spawnProbe?.postMessage({
    ring: readShared(request.resources[0]!.endpoint.buffer),
    cell: readShared(request.cells[0]!),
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
