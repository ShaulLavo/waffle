import { ProcessOwnerService, type OwnerControlMessage } from "../../proc/owner/service.ts";

/**
 * The production process owner on its own thread, for tests whose guest client spawns with the
 * blocking `spawn`. An `echo` returns after every launch the owner already posted, because each
 * spawn without a kernel call finishes within the turn that claimed it.
 */
declare const self: Worker;
const service = new ProcessOwnerService({ postMessage: (message) => self.postMessage(message) });
self.onmessage = (event: MessageEvent) => {
  const message = event.data as OwnerControlMessage | { type: "echo"; id: number };
  if (message.type === "echo") {
    self.postMessage(message);
    return;
  }
  service.handle(message);
};
