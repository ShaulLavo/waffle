import {
  ProcessOwnerService,
  type OwnerControlMessage,
  type OwnerPageMessage,
} from "../../proc/owner/service.ts";
import { describeFailure } from "../owner-record.ts";
import { OWNER_PROGRESS, OwnerProgress, type OwnerWatchSetup } from "../owner-watch.ts";

declare const self: Worker;

/**
 * The production process owner on the harness's owner thread, loaded by its bootstrap
 * (`owner-harness-worker.ts`) once the `watch` setup arrives. Returns the handler for every
 * later control message. It counts its progress for the harness watchdog, and an error that
 * escapes it or a `fault` message faults the harness, as the page does in production.
 */
export function serveOwner(setup: OwnerWatchSetup): (message: OwnerControlMessage) => void {
  const progress = new OwnerProgress(setup);
  const page = {
    postMessage(message: OwnerPageMessage) {
      self.postMessage(message);
      // The page faults the owner on this message; here it shares a thread with blocked guests.
      if (message.type === "fault") progress.escaped(`owner faulted: ${message.message}`);
    },
  };
  const service = new ProcessOwnerService(page, progress.barrier());
  self.addEventListener("error", (event: ErrorEvent) =>
    progress.escaped(describeFailure(event.error ?? event.message)),
  );
  self.addEventListener("unhandledrejection", (event: Event) =>
    progress.escaped(describeFailure((event as PromiseRejectionEvent).reason)),
  );
  progress.started();
  return (message) => {
    observe(progress, message);
    service.handle(message);
  };
}

function observe(progress: OwnerProgress, message: OwnerControlMessage): void {
  if (message.type === "root") progress.directory(message.directory);
  if (message.type !== "image") return;
  progress.count(OWNER_PROGRESS.IMAGES);
  progress.directory(message.directory);
  message.port?.addEventListener("message", () => progress.count(OWNER_PROGRESS.DELIVERED));
}
