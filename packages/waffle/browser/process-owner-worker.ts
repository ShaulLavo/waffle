import { ProcessOwnerService, type OwnerControlMessage } from "../proc/owner/service.js";

/**
 * The process owner: one dedicated Worker that serves every spawn as two synchronous turns.
 * The page talks to it on this Worker's own channel; every image publishes on its own lane and
 * rings the doorbell.
 */
const service = new ProcessOwnerService({
  postMessage: (message) => self.postMessage(message),
});
self.onmessage = (event: MessageEvent) => service.handle(event.data as OwnerControlMessage);
