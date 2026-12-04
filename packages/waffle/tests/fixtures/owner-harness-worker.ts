import { ProcessOwnerService, type OwnerControlMessage } from "../../proc/owner/service.ts";

/**
 * The production process owner on its own thread, for tests whose guest client spawns with the
 * blocking `spawn`. An `echo` returns after every launch the owner already posted, because each
 * spawn without a kernel call finishes within the turn that claimed it.
 */
declare const self: Worker;
const service = new ProcessOwnerService({ postMessage: (message) => self.postMessage(message) });
let laneProbe: MessagePort | undefined;
self.onmessage = (event: MessageEvent) => {
  const message = event.data as
    | OwnerControlMessage
    | { type: "echo"; id: number }
    | { type: "observe-image-lane"; port: MessagePort };
  if (message.type === "observe-image-lane") {
    laneProbe = message.port;
    return;
  }
  if (message.type === "echo") {
    self.postMessage(message);
    return;
  }
  service.handle(message);
  if (message.type === "image" && message.lane && laneProbe) {
    observeLane(message.lane, laneProbe);
    laneProbe = undefined;
  }
};

function observeLane(lane: SharedArrayBuffer, port: MessagePort): void {
  const words = new Int32Array(lane);
  port.onmessage = (event: MessageEvent) => {
    if (event.data === "fault") {
      self.postMessage({ type: "fault", message: "owner fault injected after image registration" });
      return;
    }
    Atomics.store(words, 0, 42);
    port.postMessage(Atomics.load(words, 0));
  };
  port.postMessage("mapped");
}
